//! What happens here and on main, and what is to come out of it.

use Step::{Main, Us};

pub enum Step {
    Us(&'static str),
    Main(&'static str),
}

/// Shell scripts are run in a checkout of the side they change. They have `txt FILE
/// NAME [LINES]`, a text whose lines no other file has; `line FILE N TEXT`, which
/// replaces a line; and `png FILE PICTURE [LEVEL]`, a file that isn't text, whose
/// level stands for how the same picture was compressed.
pub struct Case {
    pub name: &'static str,
    /// Adds to `START`.
    pub also: &'static str,
    pub steps: &'static [Step],
    /// Each as `base|main|ours`, with `-` for a side that has nothing.
    pub conflicts: &'static [&'static str],
    /// Files we have in the end, and a text in each.
    pub here: &'static [(&'static str, &'static str)],
    pub not_here: &'static [(&'static str, &'static str)],
    pub gone: &'static [&'static str],
    pub as_on_main: &'static [&'static str],
}

const CASE: Case = Case {
    name: "",
    also: "",
    steps: &[],
    conflicts: &[],
    here: &[],
    not_here: &[],
    gone: &[],
    as_on_main: &[],
};

/// The commands that scripts have; see `Case`.
pub const HELPERS: &str = r#"
moves="$PWD.moves"; : > "$moves"
txt() { mkdir -p "$(dirname "$1")"; for i in $(seq "${3:-12}"); do echo "$2 line $i"; done > "$1"; }
line() { sed -i "${2}s/.*/$3/" "$1"; }
png() { mkdir -p "$(dirname "$1")"; printf 'PNG\0%s %s' "$2" "${3:-6}" > "$1"; }
mv() { echo "$1:$2" >> "$moves"; command mv "$1" "$2"; }
git() { [ "$1" != mv ] || echo "$2:$3" >> "$moves"; command git "$@"; }
"#;

/// What both sides start from.
pub const START: &str = "txt a.typ alpha; txt b.typ beta
txt forms/waiver.typ waiver; txt forms/cover.typ cover
mkdir img; png img/logo.png 1; png img/map.png 2
ln -s a.typ link.typ";

#[rustfmt::skip]
pub const CASES: &[Case] = &[
    Case {
        name: "main adds a folder with images",
        steps: &[Us("line a.typ 2 OURS"), Main("mkdir -p n/d; png n/d/x.png 5; txt n/t.typ new")],
        here: &[("a.typ", "OURS")],
        as_on_main: &["n/d/x.png", "n/t.typ"],
        ..CASE
    },
    Case {
        name: "main deletes a folder we did not touch",
        steps: &[Us("line a.typ 2 OURS"), Main("rm -r forms")],
        here: &[("a.typ", "OURS")],
        gone: &["forms/waiver.typ", "forms/cover.typ"],
        ..CASE
    },
    Case {
        name: "main deletes a folder, we edited one file in it",
        steps: &[Us("line forms/waiver.typ 3 OURS"), Main("rm -r forms")],
        conflicts: &["forms/waiver.typ|-|forms/waiver.typ"],
        here: &[("forms/waiver.typ", "OURS")],
        gone: &["forms/cover.typ"],
        ..CASE
    },
    Case {
        name: "main renames a folder, we edited one file in it",
        steps: &[Us("line forms/waiver.typ 3 OURS"), Main("git mv forms papers")],
        here: &[("papers/waiver.typ", "OURS")],
        gone: &["forms/waiver.typ", "forms/cover.typ"],
        as_on_main: &["papers/cover.typ"],
        ..CASE
    },
    Case {
        name: "main renames a folder and edits the same file elsewhere",
        steps: &[
            Us("line forms/waiver.typ 3 OURS"),
            Main("git mv forms papers; line papers/waiver.typ 9 MAIN"),
        ],
        here: &[("papers/waiver.typ", "OURS"), ("papers/waiver.typ", "MAIN")],
        gone: &["forms/waiver.typ"],
        ..CASE
    },
    Case {
        name: "main renames a folder, we added a file in the old one",
        steps: &[Us("txt forms/new.typ fresh"), Main("git mv forms papers")],
        here: &[("forms/new.typ", "fresh")],
        gone: &["forms/waiver.typ"],
        as_on_main: &["papers/waiver.typ"],
        ..CASE
    },
    Case {
        name: "main renames a folder, we deleted a file in it",
        steps: &[Us("rm forms/waiver.typ"), Main("git mv forms papers")],
        conflicts: &["forms/waiver.typ|papers/waiver.typ|-"],
        gone: &["forms/waiver.typ", "papers/waiver.typ"],
        as_on_main: &["papers/cover.typ"],
        ..CASE
    },
    Case {
        name: "main puts a file where our edited folder is",
        steps: &[Us("line forms/waiver.typ 3 OURS"), Main("rm -r forms; txt forms file")],
        conflicts: &["forms|forms|forms"],
        here: &[("forms/waiver.typ", "OURS"), ("forms/cover.typ", "cover")],
        ..CASE
    },
    Case {
        name: "main puts a folder where our edited file is",
        steps: &[Us("line a.typ 2 OURS"), Main("rm a.typ; txt a.typ/x.typ x")],
        conflicts: &["a.typ|a.typ|a.typ"],
        here: &[("a.typ", "OURS")],
        ..CASE
    },
    Case {
        name: "main puts a folder where our edited image is",
        steps: &[
            Us("png img/logo.png 9"),
            Main("rm img/logo.png; txt img/logo.png/x.typ x"),
        ],
        conflicts: &["img/logo.png|img/logo.png|img/logo.png"],
        here: &[("img/logo.png", "PNG")],
        ..CASE
    },
    Case {
        name: "identical blank files: main renames the folder, we wrote in one",
        also: "for i in 1 2 3 4; do txt p/$i.typ blank; done",
        steps: &[Us("echo OURS >> p/3.typ"), Main("git mv p algebra")],
        here: &[("algebra/3.typ", "OURS")],
        gone: &["p/3.typ"],
        as_on_main: &["algebra/1.typ", "algebra/2.typ", "algebra/4.typ"],
        ..CASE
    },
    Case {
        name: "main renames a folder of 300 slightly edited files, we edited one",
        also: "for i in $(seq 300); do txt p/$i.typ file$i; done",
        steps: &[
            Us("line p/150.typ 3 OURS"),
            Main("git mv p q; for i in $(seq 300); do line q/$i.typ 9 MAIN; done"),
        ],
        here: &[("q/150.typ", "OURS"), ("q/150.typ", "MAIN"), ("q/150.typ", "file150")],
        gone: &["p/150.typ", "p/7.typ"],
        as_on_main: &["q/7.typ"],
        ..CASE
    },
    Case {
        name: "main changes an image we did not touch",
        steps: &[Us("line a.typ 2 OURS"), Main("png img/logo.png 7")],
        as_on_main: &["img/logo.png"],
        ..CASE
    },
    Case {
        name: "both change an image",
        steps: &[Us("png img/logo.png 8"), Main("png img/logo.png 7")],
        conflicts: &["img/logo.png|img/logo.png|img/logo.png"],
        ..CASE
    },
    Case {
        name: "both change an image the same way",
        steps: &[Us("png img/logo.png 7"), Main("png img/logo.png 7")],
        as_on_main: &["img/logo.png"],
        ..CASE
    },
    Case {
        name: "main deletes an image we changed",
        steps: &[Us("png img/logo.png 8"), Main("rm img/logo.png")],
        conflicts: &["img/logo.png|-|img/logo.png"],
        here: &[("img/logo.png", "PNG")],
        ..CASE
    },
    Case {
        name: "main changes an image we deleted",
        steps: &[Us("rm img/logo.png"), Main("png img/logo.png 7")],
        conflicts: &["img/logo.png|img/logo.png|-"],
        gone: &["img/logo.png"],
        ..CASE
    },
    Case {
        name: "main moves an image we changed",
        steps: &[Us("png img/logo.png 8"), Main("git mv img/logo.png seal.png")],
        here: &[("seal.png", "PNG")],
        gone: &["img/logo.png"],
        ..CASE
    },
    Case {
        name: "main changes an image we moved",
        steps: &[Us("mv img/logo.png seal.png"), Main("png img/logo.png 7")],
        here: &[("seal.png", "PNG")],
        gone: &["img/logo.png"],
        ..CASE
    },
    Case {
        name: "main moves and recompresses an image we changed",
        steps: &[Us("png img/logo.png 8"), Main("rm img/logo.png; png seal.png 1 1")],
        conflicts: &["img/logo.png|-|img/logo.png"],
        here: &[("img/logo.png", "PNG")],
        as_on_main: &["seal.png"],
        ..CASE
    },
    Case {
        name: "main moves an image we did not touch",
        steps: &[Us("line a.typ 2 OURS"), Main("git mv img/logo.png seal.png")],
        gone: &["img/logo.png"],
        as_on_main: &["seal.png"],
        ..CASE
    },
    Case {
        name: "main moves an image we deleted",
        steps: &[Us("rm img/logo.png"), Main("git mv img/logo.png seal.png")],
        conflicts: &["img/logo.png|seal.png|-"],
        gone: &["img/logo.png", "seal.png"],
        ..CASE
    },
    Case {
        name: "main makes a text we edited an image",
        steps: &[Us("line a.typ 2 OURS"), Main("png a.typ 4")],
        conflicts: &["a.typ|a.typ|a.typ"],
        here: &[("a.typ", "OURS")],
        ..CASE
    },
    Case {
        name: "both add different images at one path",
        steps: &[Us("png new.png 8"), Main("png new.png 7")],
        conflicts: &["-|new.png|new.png"],
        ..CASE
    },
    Case {
        name: "main adds a link",
        steps: &[Us("line a.typ 2 OURS"), Main("ln -s forms/cover.typ c.typ")],
        as_on_main: &["c.typ"],
        ..CASE
    },
    Case {
        name: "main points a link elsewhere",
        steps: &[Us("line a.typ 2 OURS"), Main("ln -sf b.typ link.typ")],
        as_on_main: &["link.typ"],
        ..CASE
    },
    Case {
        name: "both point a link elsewhere",
        steps: &[Us("ln -sf forms/cover.typ link.typ"), Main("ln -sf b.typ link.typ")],
        conflicts: &["link.typ|link.typ|link.typ"],
        here: &[("link.typ", "forms/cover.typ")],
        not_here: &[("link.typ", "b.typ")],
        ..CASE
    },
    Case {
        name: "main deletes a link we pointed elsewhere",
        steps: &[Us("ln -sf b.typ link.typ"), Main("rm link.typ")],
        conflicts: &["link.typ|-|link.typ"],
        here: &[("link.typ", "b.typ")],
        ..CASE
    },
    Case {
        name: "main moves a link we pointed elsewhere",
        steps: &[Us("ln -sf b.typ link.typ"), Main("git mv link.typ l2.typ")],
        here: &[("l2.typ", "b.typ")],
        gone: &["link.typ"],
        ..CASE
    },
    Case {
        name: "main makes a file we edited a link",
        steps: &[Us("line a.typ 2 OURS"), Main("rm a.typ; ln -s b.typ a.typ")],
        conflicts: &["a.typ|a.typ|a.typ"],
        here: &[("a.typ", "OURS")],
        ..CASE
    },
    Case {
        name: "main makes a link we changed a file",
        steps: &[Us("ln -sf b.typ link.typ"), Main("rm link.typ; txt link.typ real")],
        conflicts: &["link.typ|link.typ|link.typ"],
        here: &[("link.typ", "b.typ")],
        ..CASE
    },
    Case {
        name: "main moves a file we edited and leaves a link in its place",
        steps: &[Us("line a.typ 2 OURS"), Main("git mv a.typ shared.typ; ln -s shared.typ a.typ")],
        here: &[("shared.typ", "OURS")],
        as_on_main: &["a.typ"],
        ..CASE
    },
    Case {
        name: "we move a file main edits and leave a link in its place",
        steps: &[Us("mv a.typ shared.typ; ln -s shared.typ a.typ"), Main("line a.typ 9 MAIN")],
        here: &[("shared.typ", "MAIN"), ("a.typ", "shared.typ")],
        ..CASE
    },
    Case {
        name: "main replaces a folder we edited in with a link",
        steps: &[
            Us("line forms/waiver.typ 3 OURS"),
            Main("git mv forms papers; ln -s papers forms"),
        ],
        conflicts: &["forms|forms|forms"],
        here: &[("forms/waiver.typ", "OURS")],
        as_on_main: &["papers/waiver.typ"],
        ..CASE
    },
    Case {
        name: "main replaces an untouched folder with a link",
        steps: &[Us("line a.typ 2 OURS"), Main("git mv forms papers; ln -s papers forms")],
        as_on_main: &["forms", "papers/waiver.typ", "papers/cover.typ"],
        ..CASE
    },
    Case {
        name: "main replaces a link with a folder, we changed the link",
        steps: &[Us("ln -sf b.typ link.typ"), Main("rm link.typ; txt link.typ/x.typ x")],
        conflicts: &["link.typ|link.typ|link.typ"],
        here: &[("link.typ", "b.typ")],
        ..CASE
    },
    Case {
        name: "main adds a submodule",
        steps: &[
            Us("line a.typ 2 OURS"),
            Main("git update-index --add --cacheinfo 160000,1111111111111111111111111111111111111111,sub; mkdir sub"),
        ],
        here: &[("a.typ", "OURS")],
        as_on_main: &["sub"],
        ..CASE
    },
    Case {
        name: "main moves a file nobody edited",
        steps: &[Us("line b.typ 2 OURS"), Main("git mv a.typ c.typ")],
        gone: &["a.typ"],
        as_on_main: &["c.typ"],
        ..CASE
    },
    Case {
        name: "main moves a file we edited",
        steps: &[Us("line a.typ 2 OURS"), Main("git mv a.typ c.typ")],
        here: &[("c.typ", "OURS")],
        gone: &["a.typ"],
        ..CASE
    },
    Case {
        name: "main moves and edits a file we edited, other lines",
        steps: &[Us("line a.typ 2 OURS"), Main("git mv a.typ c.typ; line c.typ 9 MAIN")],
        here: &[("c.typ", "OURS"), ("c.typ", "MAIN")],
        gone: &["a.typ"],
        ..CASE
    },
    Case {
        name: "main moves and edits a file we edited, same line",
        steps: &[
            Us("line a.typ 2 OURS"),
            Main("git mv a.typ c.typ; line c.typ 2 MAIN; line c.typ 9 MORE"),
        ],
        conflicts: &["c.typ|c.typ|c.typ"],
        here: &[("c.typ", "OURS"), ("c.typ", "MORE")],
        gone: &["a.typ"],
        ..CASE
    },
    Case {
        name: "main moves a file twice, we edit in between",
        steps: &[
            Us("line a.typ 2 OURS"),
            Main("git mv a.typ c.typ"),
            Us("line c.typ 5 AGAIN"),
            Main("git mv c.typ d.typ"),
        ],
        here: &[("d.typ", "OURS"), ("d.typ", "AGAIN")],
        gone: &["a.typ", "c.typ"],
        ..CASE
    },
    Case {
        name: "main moves a file while it is in conflict",
        steps: &[Us("line a.typ 2 OURS"), Main("line a.typ 2 MAIN"), Main("git mv a.typ c.typ")],
        conflicts: &["c.typ|c.typ|c.typ"],
        here: &[("c.typ", "OURS")],
        gone: &["a.typ"],
        ..CASE
    },
    Case {
        name: "main moves a file and more than half rewrites it",
        steps: &[
            Us("line a.typ 2 OURS"),
            Main("rm a.typ; txt c.typ rewritten; sed -i 1s/.*/alpha\\ line\\ 1/ c.typ"),
        ],
        conflicts: &["a.typ|-|a.typ"],
        here: &[("a.typ", "OURS")],
        as_on_main: &["c.typ"],
        ..CASE
    },
    Case {
        name: "main deletes a file we moved",
        steps: &[Us("mv a.typ c.typ"), Main("rm a.typ")],
        conflicts: &["a.typ|-|c.typ"],
        here: &[("c.typ", "alpha")],
        gone: &["a.typ"],
        ..CASE
    },
    Case {
        name: "main deletes a file we moved and edited",
        steps: &[Us("mv a.typ c.typ; line c.typ 2 OURS"), Main("rm a.typ")],
        conflicts: &["a.typ|-|c.typ"],
        here: &[("c.typ", "OURS")],
        ..CASE
    },
    Case {
        name: "main moves a file we deleted",
        steps: &[Us("rm a.typ"), Main("git mv a.typ c.typ")],
        conflicts: &["a.typ|c.typ|-"],
        gone: &["a.typ", "c.typ"],
        ..CASE
    },
    Case {
        name: "both move a file to different names",
        steps: &[Us("mv a.typ c.typ"), Main("git mv a.typ d.typ")],
        conflicts: &["a.typ|d.typ|c.typ"],
        here: &[("c.typ", "alpha")],
        gone: &["a.typ", "d.typ"],
        ..CASE
    },
    Case {
        name: "both move a file to different names and edit it",
        steps: &[
            Us("mv a.typ c.typ; line c.typ 2 OURS"),
            Main("git mv a.typ d.typ; line d.typ 9 MAIN"),
        ],
        conflicts: &["a.typ|d.typ|c.typ"],
        here: &[("c.typ", "OURS"), ("c.typ", "MAIN")],
        gone: &["d.typ"],
        ..CASE
    },
    Case {
        name: "both move a file to the same name",
        steps: &[
            Us("mv a.typ c.typ; line c.typ 2 OURS"),
            Main("git mv a.typ c.typ; line c.typ 9 MAIN"),
        ],
        here: &[("c.typ", "OURS"), ("c.typ", "MAIN")],
        gone: &["a.typ"],
        ..CASE
    },
    Case {
        name: "both move a file apart, then main moves it back",
        steps: &[Us("mv a.typ c.typ"), Main("git mv a.typ d.typ"), Main("git mv d.typ a.typ")],
        here: &[("c.typ", "alpha")],
        gone: &["a.typ", "d.typ"],
        ..CASE
    },
    Case {
        name: "main moves a file onto a name we use for another",
        steps: &[Us("line a.typ 2 OURS; txt c.typ mine"), Main("git mv a.typ c.typ")],
        conflicts: &["a.typ|-|a.typ", "-|c.typ|c.typ"],
        here: &[("a.typ", "OURS"), ("c.typ", "mine")],
        ..CASE
    },
    Case {
        name: "main moves a file nobody edited onto a name we use",
        steps: &[Us("txt c.typ mine"), Main("git mv a.typ c.typ")],
        conflicts: &["-|c.typ|c.typ"],
        here: &[("c.typ", "mine")],
        gone: &["a.typ"],
        ..CASE
    },
    Case {
        name: "we move a file onto a name main uses for another",
        steps: &[Us("mv a.typ c.typ"), Main("txt c.typ theirs")],
        conflicts: &["-|c.typ|c.typ"],
        here: &[("c.typ", "alpha")],
        gone: &["a.typ"],
        ..CASE
    },
    Case {
        name: "both move apart and main reuses the old name",
        steps: &[Us("mv a.typ c.typ"), Main("git mv a.typ d.typ; txt a.typ other")],
        conflicts: &["a.typ|a.typ|-"],
        here: &[("c.typ", "alpha")],
        as_on_main: &["d.typ"],
        ..CASE
    },
    Case {
        name: "main moves a file into a folder, we edited it",
        steps: &[Us("line a.typ 2 OURS"), Main("mkdir ch; git mv a.typ ch/a.typ")],
        here: &[("ch/a.typ", "OURS")],
        gone: &["a.typ"],
        ..CASE
    },
    Case {
        name: "main moves a file into a folder named like our file",
        steps: &[Us("line a.typ 2 OURS; txt ch mine"), Main("mkdir ch; git mv a.typ ch/a.typ")],
        conflicts: &["-|ch|ch", "a.typ|-|a.typ"],
        here: &[("a.typ", "OURS"), ("ch", "mine")],
        ..CASE
    },
    Case {
        name: "main swaps two names, we edited shared lines of one",
        also: "(for k in $(seq 6); do echo \"common $k\"; done; cat a.typ) > t1; (for k in $(seq 6); do echo \"common $k\"; done; cat b.typ) > t2; mv t1 a.typ; mv t2 b.typ",
        steps: &[Us("line a.typ 2 OURS"), Main("mv a.typ t; mv b.typ a.typ; mv t b.typ")],
        conflicts: &["-|a.typ|a.typ"],
        here: &[("a.typ", "OURS"), ("a.typ", "alpha")],
        as_on_main: &["b.typ"],
        ..CASE
    },
    Case {
        name: "main shifts numbered files up, we edited one",
        also: "mkdir p; n=(x one two three); for i in 1 2 3; do (for k in $(seq 6); do echo \"common $k\"; done; for j in 1 2 3 4 5; do echo \"${n[$i]} $j\"; done) > p/$i.typ; done",
        steps: &[
            Us("line p/2.typ 2 OURS"),
            Main("mv p/3.typ p/4.typ; mv p/2.typ p/3.typ; mv p/1.typ p/2.typ; txt p/1.typ brandnew"),
        ],
        conflicts: &["-|p/2.typ|p/2.typ"],
        here: &[("p/2.typ", "OURS"), ("p/2.typ", "two")],
        as_on_main: &["p/1.typ", "p/3.typ", "p/4.typ"],
        ..CASE
    },
    Case {
        name: "main renumbers and drops the first, we edited the first",
        also: "mkdir p; n=(x one two three); for i in 1 2 3; do (for k in $(seq 6); do echo \"common $k\"; done; for j in 1 2 3; do echo \"${n[$i]} $j\"; done) > p/$i.typ; done",
        steps: &[
            Us("line p/1.typ 2 OURS"),
            Main("mv p/3.typ p/4.typ; mv p/2.typ p/3.typ; rm p/1.typ"),
        ],
        conflicts: &["p/1.typ|-|p/1.typ"],
        here: &[("p/1.typ", "OURS")],
        not_here: &[("p/4.typ", "OURS")],
        as_on_main: &["p/3.typ", "p/4.typ"],
        ..CASE
    },
    Case {
        name: "main moves a script and we edit it",
        also: "txt s.sh script",
        steps: &[Us("line s.sh 2 OURS"), Main("git mv s.sh t.sh; chmod +x t.sh")],
        here: &[("t.sh", "OURS")],
        gone: &["s.sh"],
        ..CASE
    },
    Case {
        name: "main moves a file, then takes it back",
        steps: &[Us("line a.typ 2 OURS"), Main("git mv a.typ c.typ"), Main("git mv c.typ a.typ")],
        here: &[("a.typ", "OURS")],
        gone: &["c.typ"],
        ..CASE
    },
    Case {
        name: "main renames only the case of a name",
        steps: &[Us("line a.typ 2 OURS"), Main("git mv a.typ A.typ")],
        here: &[("A.typ", "OURS")],
        gone: &["a.typ"],
        ..CASE
    },
    Case {
        name: "main puts a folder where we moved a file away",
        steps: &[Us("mv a.typ c.typ"), Main("rm a.typ; txt a.typ/x.typ x")],
        conflicts: &["a.typ|a.typ|-"],
        here: &[("c.typ", "alpha")],
        ..CASE
    },
    Case {
        name: "main puts a file where we moved a whole folder away",
        steps: &[Us("mv forms papers"), Main("rm -r forms; txt forms file")],
        conflicts: &["forms|forms|-"],
        here: &[("papers/waiver.typ", "waiver")],
        ..CASE
    },
    Case {
        name: "we put another file at a name, main edits the first line",
        steps: &[Us("mv b.typ z.typ; mv a.typ b.typ; txt a.typ other"), Main("line a.typ 1 MAIN")],
        here: &[("a.typ", "other"), ("b.typ", "MAIN"), ("b.typ", "alpha")],
        ..CASE
    },
    Case {
        name: "main takes back an edit both made",
        steps: &[
            Us("line a.typ 2 OURS; line a.typ 9 SAME"),
            Main("line a.typ 9 SAME"),
            Main("line a.typ 9 'alpha line 9'"),
        ],
        here: &[("a.typ", "OURS")],
        not_here: &[("a.typ", "SAME")],
        ..CASE
    },
    Case {
        name: "main takes back a line in a file with a conflict",
        steps: &[
            Us("line a.typ 2 OURS"),
            Main("line a.typ 2 MAIN; line a.typ 9 BACK"),
            Main("line a.typ 9 'alpha line 9'"),
        ],
        conflicts: &["a.typ|a.typ|a.typ"],
        here: &[("a.typ", "OURS")],
        not_here: &[("a.typ", "BACK")],
        ..CASE
    },
    Case {
        name: "main takes back a move and an edit",
        steps: &[
            Us("line a.typ 2 OURS"),
            Main("git mv a.typ c.typ; line c.typ 9 BACK"),
            Main("git mv c.typ a.typ; line a.typ 9 'alpha line 9'"),
        ],
        here: &[("a.typ", "OURS")],
        not_here: &[("a.typ", "BACK")],
        gone: &["c.typ"],
        ..CASE
    },
    Case {
        name: "undoing our line ends the conflict",
        steps: &[
            Us("line a.typ 2 OURS"),
            Main("line a.typ 2 MAIN"),
            Us("line a.typ 2 'alpha line 2'"),
        ],
        here: &[("a.typ", "MAIN")],
        as_on_main: &["a.typ"],
        ..CASE
    },
    Case {
        name: "undoing our line ends the conflict after main moved it",
        steps: &[
            Us("line a.typ 2 OURS"),
            Main("git mv a.typ c.typ; line c.typ 2 MAIN"),
            Us("line c.typ 2 'alpha line 2'"),
        ],
        here: &[("c.typ", "MAIN")],
        as_on_main: &["c.typ"],
        ..CASE
    },
    Case {
        name: "undoing our move ends a moved apart conflict",
        steps: &[Us("mv a.typ c.typ"), Main("git mv a.typ d.typ"), Us("mv c.typ a.typ")],
        here: &[("d.typ", "alpha")],
        gone: &["a.typ", "c.typ"],
        ..CASE
    },
    Case {
        name: "undoing our move ends a main deleted conflict",
        steps: &[Us("mv a.typ c.typ"), Main("rm a.typ"), Us("mv c.typ a.typ")],
        gone: &["a.typ", "c.typ"],
        ..CASE
    },
    Case {
        name: "typing what main has ends the conflict",
        steps: &[Us("line a.typ 2 OURS"), Main("line a.typ 2 MAIN"), Us("line a.typ 2 MAIN")],
        here: &[("a.typ", "MAIN")],
        as_on_main: &["a.typ"],
        ..CASE
    },
];
