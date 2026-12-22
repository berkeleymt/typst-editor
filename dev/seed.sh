#!/bin/sh
# Creates a local git remote with a few Typst files, standing in for a GitHub
# repository in development. Add it in the app as the repository `bmt/demo`.
set -eu
cd "$(dirname "$0")"
remote="$PWD/remotes/bmt/demo"
[ -d "$remote" ] && { echo "$remote already exists"; exit 0; }

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
git init -q -b main "$work"
mkdir -p "$work/handbook" "$work/lib"
cat > "$work/main.typ" <<'TYP'
#import "lib/style.typ": title

#title[Demo workspace]

Edit this file, then commit: the change lands on `main` as one commit.
TYP
cat > "$work/lib/style.typ" <<'TYP'
#let title(body) = align(center, text(20pt, weight: "bold", body))
TYP
cat > "$work/handbook/welcome.typ" <<'TYP'
= Welcome

A second file, in a folder.
TYP
git -C "$work" add -A
git -C "$work" -c user.name=Seed -c user.email=seed@localhost commit -q -m "Initial files"
mkdir -p "$(dirname "$remote")"
git clone -q --bare "$work" "$remote"
echo "created $remote"
