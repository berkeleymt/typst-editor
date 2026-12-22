//! Which files of a commit use which others.

use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    path::{Component, Path},
};

use anyhow::Result;
use git2::{Oid, Repository};
use typst::syntax::{SyntaxKind, SyntaxNode, ast, package::PackageSpec};

use super::{list_files, read_file};

/// Each Typst file that uses other files of the workspace, with those it names itself.
pub type Uses = BTreeMap<String, BTreeSet<String>>;

/// Reads from the source which files each Typst file uses. Any string that
/// names a file counts, whether it is imported, included, read or handed to a
/// function that does; a path put together while compiling is missed. In a
/// package's file, `/` is the package when it is imported as one and the
/// workspace when it is opened by path, so what either leads to counts.
pub fn uses(repo: &Repository, commit: Oid) -> Result<Uses> {
    let paths: HashSet<String> = list_files(repo, commit)?
        .into_iter()
        .map(|f| f.path)
        .collect();
    let mut packages = HashMap::new();
    let mut uses = Uses::new();
    for path in paths.iter().filter(|p| p.ends_with(".typ")) {
        let text = read_file(repo, commit, path)?.unwrap_or_default();
        let Ok(text) = std::str::from_utf8(&text) else {
            continue;
        };
        let mut strings = HashSet::new();
        strings_in(&typst::syntax::parse(text), &mut strings);
        let roots = BTreeSet::from(["", package_root(path, &paths)]);
        let mut used = BTreeSet::new();
        for string in strings {
            let found = match string.parse::<PackageSpec>() {
                Ok(spec) if spec.namespace == "local" => match packages.get(&spec) {
                    Some(known) => Clone::clone(known),
                    None => {
                        let files = package_files(repo, commit, &spec)?;
                        packages.insert(spec, files.clone());
                        files
                    }
                },
                _ => roots
                    .iter()
                    .filter_map(|root| resolve(root, path, &string))
                    .collect(),
            };
            used.extend(found.into_iter().filter(|f| f != path && paths.contains(f)));
        }
        if !used.is_empty() {
            uses.insert(path.clone(), used);
        }
    }
    Ok(uses)
}

/// `paths` and every file that uses one of them, directly or through others.
pub fn reached(uses: &[Uses], paths: &[String]) -> BTreeSet<String> {
    let mut reached: BTreeSet<String> = paths.iter().cloned().collect();
    loop {
        let before = reached.len();
        for (user, used) in uses.iter().flatten() {
            if !used.is_disjoint(&reached) {
                reached.insert(user.clone());
            }
        }
        if reached.len() == before {
            return reached;
        }
    }
}

fn strings_in(node: &SyntaxNode, found: &mut HashSet<String>) {
    if node.kind() == SyntaxKind::Str
        && let Some(string) = node.cast::<ast::Str>()
    {
        found.insert(string.get().to_string());
    }
    for child in node.children() {
        strings_in(child, found);
    }
}

/// The folder of the package that the file at `path` is in; empty if it isn't in one.
fn package_root<'a>(path: &'a str, paths: &HashSet<String>) -> &'a str {
    let ends: Vec<usize> = path.match_indices('/').map(|(end, _)| end).collect();
    // `packages/<name>/<version>` before `packages/<name>`.
    let folders = [2, 1].map(|depth| ends.get(depth).map(|&end| &path[..end]));
    let is_package =
        |dir: &&str| dir.starts_with("packages/") && paths.contains(&format!("{dir}/typst.toml"));
    folders.into_iter().flatten().find(is_package).unwrap_or("")
}

/// The path `named` leads to from the file at `from`, or `None` if it leaves `root`.
fn resolve(root: &str, from: &str, named: &str) -> Option<String> {
    let within = from.strip_prefix(root)?.trim_start_matches('/');
    // Joining a path that starts with `/` starts over, as Typst does at the root.
    let joined = Path::new(within).parent()?.join(named);
    let mut parts: Vec<&str> = Vec::new();
    for part in joined.components() {
        match part {
            Component::Normal(name) => parts.push(name.to_str()?),
            Component::ParentDir => drop(parts.pop()?),
            _ => {}
        }
    }
    let path = parts.join("/");
    Some(match root {
        "" => path,
        _ => format!("{root}/{path}"),
    })
}

/// Where a `@local` package keeps its files: `packages/<name>/<version>`, or
/// `packages/<name>` for one that isn't versioned by folder.
pub fn local_package_dir(
    repo: &Repository,
    commit: Oid,
    spec: &PackageSpec,
) -> Result<(String, Option<Vec<u8>>)> {
    let versioned = format!("packages/{}/{}", spec.name, spec.version);
    if let Some(manifest) = read_file(repo, commit, &format!("{versioned}/typst.toml"))? {
        return Ok((versioned, Some(manifest)));
    }
    let dir = format!("packages/{}", spec.name);
    let manifest = read_file(repo, commit, &format!("{dir}/typst.toml"))?;
    Ok((dir, manifest))
}

/// What importing a `@local` package reads first: its manifest, and the entrypoint that names.
fn package_files(repo: &Repository, commit: Oid, spec: &PackageSpec) -> Result<Vec<String>> {
    let (dir, manifest) = local_package_dir(repo, commit, spec)?;
    let entry = manifest
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .and_then(|text| text.parse::<toml::Table>().ok())
        .and_then(|toml| Some(toml.get("package")?.get("entrypoint")?.as_str()?.to_owned()));
    let manifest = format!("{dir}/typst.toml");
    let entry = entry.and_then(|entry| resolve(&dir, &manifest, &entry));
    Ok([manifest].into_iter().chain(entry).collect())
}

#[cfg(test)]
mod tests {
    use super::resolve;

    #[test]
    fn paths_lead_from_the_file_that_names_them() {
        let from = "guides/day/food.typ";
        for (named, path) in [
            ("menu.csv", Some("guides/day/menu.csv")),
            ("../../lib/style.typ", Some("lib/style.typ")),
            ("/lib/style.typ", Some("lib/style.typ")),
            ("./a/../b.typ", Some("guides/day/b.typ")),
            ("../../../out.typ", None),
        ] {
            assert_eq!(resolve("", from, named).as_deref(), path, "{named}");
        }
        let (root, from) = ("packages/brand", "packages/brand/src/lib.typ");
        for (named, path) in [
            ("/colors.typ", Some("packages/brand/colors.typ")),
            ("../colors.typ", Some("packages/brand/colors.typ")),
            ("../../colors.typ", None),
        ] {
            assert_eq!(resolve(root, from, named).as_deref(), path, "{named}");
        }
    }
}
