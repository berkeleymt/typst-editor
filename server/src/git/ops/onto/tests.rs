use std::collections::BTreeSet;
use std::path::Path;
use std::process::Command;

use anyhow::{Result, ensure};
use git2::{Oid, Repository};

use super::super::likeness::{Files, files_in};
use super::cases::{CASES, Case, HELPERS, START, Step};
use super::{Clash, ClashSides, FileIds, Moved, at_or_inside, is_inside, merge_lines, move_onto};

/// A checkout for each side, with one repository behind both.
struct Sides {
    dir: tempfile::TempDir,
    repo: Repository,
}

impl Sides {
    fn new() -> Result<Self> {
        let dir = tempfile::tempdir()?;
        let repo = Repository::init_bare(dir.path().join("repo.git"))?;
        for side in ["main", "ours"] {
            let add = format!("git -C repo.git worktree add -q --orphan -b {side} ../{side}");
            run(dir.path(), &add)?;
        }
        Ok(Self { dir, repo })
    }

    /// Runs `script` where the side has `files`, and answers with what it has then.
    fn change(&self, side: &str, files: &Files, script: &str) -> Result<Files> {
        let dir = self.dir.path().join(side);
        let tree = write(&self.repo, files)?;
        run(
            &dir,
            &format!("git read-tree {tree} && git checkout-index -fa && git clean -fdq"),
        )?;
        run(&dir, &format!("{HELPERS}{script}\ngit add -A"))?;
        let tree = run(&dir, "git write-tree")?;
        files_in(&self.repo, &self.repo.find_tree(Oid::from_str(&tree)?)?)
    }

    /// The same on our side, where the files have `ids`, as a session's do.
    fn change_ours(&self, files: &Files, ids: &FileIds, script: &str) -> Result<(Files, FileIds)> {
        let moves = self.dir.path().join("ours.moves");
        let ours = self.change("ours", files, script)?;
        let mut ids = ids.clone();
        for (from, to) in std::fs::read_to_string(moves)?
            .lines()
            .filter_map(|l| l.split_once(':'))
        {
            ids.rename(from, to);
        }
        Ok((ours, ids))
    }

    /// With `ids` as from before one side of `base` and `ours` was changed.
    fn move_onto(&self, base: &Files, main: &Files, ours: &Files, ids: &FileIds) -> Result<Moved> {
        let ids = ids.clone().matched(base, ours);
        move_onto(&self.repo, base, main, ours, &ids)
    }

    fn text_at(&self, files: &Files, path: &str) -> Option<String> {
        let blob = self.repo.find_blob(files.get(path)?.0);
        Some(blob.map_or(String::new(), |b| {
            String::from_utf8_lossy(b.content()).into_owned()
        }))
    }
}

fn run(dir: &Path, script: &str) -> Result<String> {
    let output = Command::new("bash")
        .args(["-euc", script])
        .current_dir(dir)
        .output()?;
    ensure!(
        output.status.success(),
        "{script}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(String::from_utf8(output.stdout)?.trim().to_owned())
}

/// `files` as a git tree. Fails if a path is both a file and a folder.
fn write(repo: &Repository, files: &Files) -> Result<Oid> {
    let mut tree = repo.treebuilder(None)?;
    let mut folders = BTreeSet::new();
    for (path, entry) in files {
        match path.split_once('/') {
            Some((folder, _)) => {
                folders.insert(folder);
            }
            None => {
                tree.insert(path, entry.0, entry.1)?;
            }
        }
    }
    for folder in folders {
        ensure!(
            tree.get(folder)?.is_none(),
            "a file and a folder at {folder}"
        );
        let inside = at_or_inside(files, folder).into_iter();
        let inside = inside.map(|(path, entry)| (path[folder.len() + 1..].to_owned(), entry));
        tree.insert(folder, write(repo, &inside.collect())?, 0o040000)?;
    }
    Ok(tree.write()?)
}

fn show(clash: &Clash) -> String {
    let (main, ours) = match &clash.sides {
        ClashSides::Both { main, ours } => (main.as_str(), ours.as_str()),
        ClashSides::MainDeleted { ours } => ("-", ours.as_str()),
        ClashSides::WeDeleted { main } => (main.as_str(), "-"),
    };
    format!("{}|{main}|{ours}", clash.base.as_deref().unwrap_or("-"))
}

/// The base and our files once `clash` is settled: the base takes main's side,
/// and we take it too or keep ours.
fn settled(moved: &Moved, main: &Files, clash: &Clash, take_main: bool) -> (Files, Files) {
    let (mains, our) = match &clash.sides {
        ClashSides::Both { main, ours } => (Some(main), Some(ours)),
        ClashSides::MainDeleted { ours } => (None, Some(ours)),
        ClashSides::WeDeleted { main } => (Some(main), None),
    };
    let remove = |files: &mut Files, path: Option<&String>| {
        if let Some(path) = path {
            files.retain(|p, _| p != path && !is_inside(p, path));
        }
    };
    let (mut base, mut ours) = (moved.base.clone(), moved.ours.clone());
    // What main has where it clashes: nothing, when it deleted the file.
    let mains_files = mains
        .map(|path| at_or_inside(main, path))
        .unwrap_or_default();
    remove(&mut base, clash.base.as_ref());
    remove(&mut base, mains);
    base.extend(mains_files.clone());
    if take_main {
        remove(&mut ours, our);
        ours.extend(mains_files);
    }
    (base, ours)
}

/// What is wrong with how a case comes out.
fn check(case: &Case) -> Result<Vec<String>> {
    let sides = Sides::new()?;
    let start = format!("{START}\n{}", case.also);
    let mut main = sides.change("main", &Files::new(), &start)?;
    let mut moved = sides.move_onto(&main, &main, &main, &FileIds::default())?;
    for step in case.steps {
        let (mut ours, mut ids) = (moved.ours, moved.ids);
        match step {
            Step::Us(script) => (ours, ids) = sides.change_ours(&ours, &ids, script)?,
            Step::Main(script) => main = sides.change("main", &main, script)?,
        }
        moved = sides.move_onto(&moved.base, &main, &ours, &ids)?;
        // What comes out can be saved.
        write(&sides.repo, &moved.base)?;
        write(&sides.repo, &moved.ours)?;
    }

    let mut wrong = Vec::new();
    let mut expect = |holds: bool, what: String| {
        if !holds {
            wrong.push(what);
        }
    };
    let clashes: BTreeSet<String> = moved.clashes.iter().map(show).collect();
    let expected = case.conflicts.iter().map(|c| c.to_string()).collect();
    expect(
        clashes == expected,
        format!("the conflicts are {clashes:?}"),
    );
    for (path, text) in case.here {
        let has = sides
            .text_at(&moved.ours, path)
            .is_some_and(|t| t.contains(text));
        expect(has, format!("{path} doesn't have {text:?}"));
    }
    for (path, text) in case.not_here {
        let has = sides
            .text_at(&moved.ours, path)
            .is_some_and(|t| t.contains(text));
        expect(!has, format!("{path} has {text:?}"));
    }
    for path in case.gone {
        expect(
            !moved.ours.contains_key(*path),
            format!("{path} is still here"),
        );
    }
    for path in case.as_on_main {
        let same = moved.ours.get(*path) == main.get(*path);
        expect(same, format!("{path} isn't as on main"));
    }
    for clash in &moved.clashes {
        for take_main in [true, false] {
            let (base, ours) = settled(&moved, &main, clash, take_main);
            let after = sides.move_onto(&base, &main, &ours, &moved.ids)?;
            let is_settled =
                !after.clashes.contains(clash) && after.clashes.len() < moved.clashes.len();
            let shown = show(clash);
            expect(is_settled, format!("{shown} comes back after settling it"));
            expect(
                after.ours == ours,
                format!("settling {shown} changed something else"),
            );
        }
    }
    Ok(wrong)
}

#[test]
fn each_case_comes_out_as_expected() {
    let mut failed = Vec::new();
    for case in CASES {
        match check(case) {
            Ok(wrong) if wrong.is_empty() => {}
            Ok(wrong) => failed.push(format!("{}: {}", case.name, wrong.join("; "))),
            Err(e) => failed.push(format!("{}: {e:#}", case.name)),
        }
    }
    assert!(failed.is_empty(), "{}", failed.join("\n"));
}

/// Which files those of the start are when main changes and we don't.
fn followed(on_main: &str, files: &[&str]) -> Result<Vec<Option<String>>> {
    let sides = Sides::new()?;
    let start = sides.change("main", &Files::new(), START)?;
    let main = sides.change("main", &start, on_main)?;
    let ids = FileIds::default().matched(&start, &start);
    let moved = move_onto(&sides.repo, &start, &main, &start, &ids)?;
    ensure!(moved.ours == main && moved.clashes.is_empty());
    let now = |path: &&str| Some(moved.ids.path(ids.at(path)?)?.to_owned());
    Ok(files.iter().map(now).collect())
}

#[test]
fn a_file_that_main_moves_is_the_same_file() -> Result<()> {
    let now = followed(
        "git mv forms papers; rm b.typ",
        &["a.typ", "forms/cover.typ", "b.typ"],
    )?;
    let is = |path: &str| Some(path.to_owned());
    assert_eq!(now, [is("a.typ"), is("papers/cover.typ"), None]);
    Ok(())
}

#[test]
fn a_file_put_where_main_moved_one_away_does_not_follow() -> Result<()> {
    for (on_ours, clash) in [
        (
            "mv a.typ t; mv b.typ a.typ; mv t b.typ",
            "a.typ|c.typ|b.typ",
        ),
        ("rm a.typ; mv b.typ a.typ", "a.typ|c.typ|-"),
    ] {
        let sides = Sides::new()?;
        let start = sides.change("main", &Files::new(), START)?;
        let main = sides.change("main", &start, "mv a.typ c.typ")?;
        let ids = FileIds::default().matched(&start, &start);
        let (ours, ids) = sides.change_ours(&start, &ids, on_ours)?;
        let mut moved = sides.move_onto(&start, &main, &ours, &ids)?;
        for _ in 0..2 {
            let clashes: Vec<String> = moved.clashes.iter().map(show).collect();
            assert_eq!(clashes, [clash]);
            assert_eq!(moved.ours, ours);
            moved = sides.move_onto(&moved.base, &main, &moved.ours, &moved.ids)?;
        }
        let (base, kept) = settled(&moved, &main, &moved.clashes[0], false);
        let after = sides.move_onto(&base, &main, &kept, &moved.ids)?;
        ensure!(after.clashes.is_empty() && after.ours == ours);
    }
    Ok(())
}

#[test]
fn edits_that_touch_clash_except_where_both_sides_made_the_same() -> Result<()> {
    let merged = |base: &str, main: &str, ours: &str| -> Result<(String, String)> {
        let (base, ours) = merge_lines(base.as_bytes(), main.as_bytes(), ours.as_bytes())?;
        Ok((String::from_utf8(base)?, String::from_utf8(ours)?))
    };
    let texts = |base: &str, ours: &str| (base.to_owned(), ours.to_owned());

    let touching = merged("a\nb\nc\n", "A\nb\nc\n", "a\nB\nc\n")?;
    assert_eq!(touching, texts("a\nb\nc\n", "a\nB\nc\n"));

    let shared_and_mains = merged("a\nb\nc\n", "A\nB\nc\n", "A\nb\nc\n")?;
    assert_eq!(shared_and_mains, texts("A\nB\nc\n", "A\nB\nc\n"));

    let shared_and_a_clash = merged("a\nb\nc\n", "A\nB\nc\n", "A\nx\nc\n")?;
    assert_eq!(shared_and_a_clash, texts("A\nb\nc\n", "A\nx\nc\n"));

    let apart = merged("a\nb\nc\n", "A\nb\nc\n", "a\nb\nC\n")?;
    assert_eq!(apart, texts("A\nb\nc\n", "A\nb\nC\n"));
    Ok(())
}
