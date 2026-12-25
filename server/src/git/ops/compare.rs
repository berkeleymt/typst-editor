//! Which lines of a text changed, exactly as the page shows it: the same as
//! `compareLines` in `web/src/lib/compare.ts`, so that the counts here are of
//! the lines drawn there. The comparison itself is `diff` of
//! `@codemirror/merge`, translated as it is, along with its odd corners. A
//! browser test compares the two; it has to pass after upgrading that package.
//! That code is under the MIT license, copyright (C) 2018-2022 by Marijn
//! Haverbeke and others.

use std::collections::HashMap;

/// Lines `from_a` to `to_a` of the old text became `from_b` to `to_b` of the
/// new one. Counted from 0, without the last.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Change {
    pub from_a: usize,
    pub to_a: usize,
    pub from_b: usize,
    pub to_b: usize,
}

/// As many as the page can tell apart, which gives each a character.
const MOST_PARTS: usize = 0x10000 - 0x800;
/// Half of the page's `scanLimit`, as `diff` takes it.
const SCAN_LIMIT: usize = 1000;

/// Changes with just a blank line between them are one.
pub fn compare_lines(old: &[&str], new: &[&str]) -> Vec<Change> {
    let mut changes: Vec<Change> = Vec::new();
    for change in compare_parts(old, new) {
        match changes.last_mut() {
            Some(last) if change.from_a == last.to_a + 1 && old[last.to_a].is_empty() => {
                last.to_a = change.to_a;
                last.to_b = change.to_b;
            }
            _ => changes.push(change),
        }
    }
    changes
}

fn compare_parts(old: &[&str], new: &[&str]) -> Vec<Change> {
    let mut ids = HashMap::new();
    let [a, b] = [old, new].map(|lines| -> Vec<u32> {
        let mut id_of = |line| {
            let next = ids.len() as u32;
            *ids.entry(line).or_insert(next)
        };
        lines.iter().map(|line| id_of(*line)).collect()
    });
    if ids.len() > MOST_PARTS {
        return compare_middle(old, new);
    }
    let mut changes = Vec::new();
    if a != b {
        find_diff(&a, whole(&a), &b, whole(&b), &mut changes);
    }
    let mut changes = normalize(&a, &b, changes);
    changes.retain(|c| c.from_a < c.to_a || c.from_b < c.to_b);
    changes
}

fn compare_middle(old: &[&str], new: &[&str]) -> Vec<Change> {
    let start = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    let (a, b) = (&old[start..], &new[start..]);
    let same = a.iter().rev().zip(b.iter().rev());
    let end = same.take_while(|(a, b)| a == b).count();
    if start + end == 0 {
        return vec![change(whole(old), whole(new))];
    }
    let mut changes = compare_parts(&a[..a.len() - end], &b[..b.len() - end]);
    for change in &mut changes {
        change.from_a += start;
        change.to_a += start;
        change.from_b += start;
        change.to_b += start;
    }
    changes
}

#[derive(Clone, Copy)]
struct Span {
    from: usize,
    to: usize,
}

impl Span {
    fn len(self) -> usize {
        self.to - self.from
    }

    fn of(self, text: &[u32]) -> &[u32] {
        &text[self.from..self.to]
    }
}

fn span(from: usize, to: usize) -> Span {
    Span { from, to }
}

fn whole<T>(text: &[T]) -> Span {
    span(0, text.len())
}

fn change(a: Span, b: Span) -> Change {
    Change {
        from_a: a.from,
        to_a: a.to,
        from_b: b.from,
        to_b: b.to,
    }
}

/// Where both have the same `len` parts.
#[derive(Clone, Copy)]
struct Shared {
    a: usize,
    b: usize,
    len: usize,
}

impl Shared {
    fn swapped(self) -> Shared {
        Shared {
            a: self.b,
            b: self.a,
            len: self.len,
        }
    }
}

fn find_diff(a: &[u32], mut in_a: Span, b: &[u32], mut in_b: Span, out: &mut Vec<Change>) {
    let prefix = common_prefix(a, in_a, b, in_b);
    in_a.from += prefix;
    in_b.from += prefix;
    let suffix = common_suffix(a, in_a, b, in_b);
    in_a.to -= suffix;
    in_b.to -= suffix;
    let (len_a, len_b) = (in_a.len(), in_b.len());
    if len_a == 0 || len_b == 0 {
        return out.push(change(in_a, in_b));
    }
    if len_a > len_b {
        if let Some(found) = position(in_a.of(a), in_b.of(b), 0) {
            let at = in_a.from + found;
            out.push(change(span(in_a.from, at), span(in_b.from, in_b.from)));
            out.push(change(span(at + len_b, in_a.to), span(in_b.to, in_b.to)));
            return;
        }
    } else if len_b > len_a
        && let Some(found) = position(in_b.of(b), in_a.of(a), 0)
    {
        let at = in_b.from + found;
        out.push(change(span(in_a.from, in_a.from), span(in_b.from, at)));
        out.push(change(span(in_a.to, in_a.to), span(at + len_a, in_b.to)));
        return;
    }
    if len_a == 1 || len_b == 1 {
        return out.push(change(in_a, in_b));
    }
    match half_match(a, in_a, b, in_b) {
        Some(shared) => around(shared, a, in_a, b, in_b, out),
        None => find_snake(a, in_a, b, in_b, out),
    }
}

fn around(shared: Shared, a: &[u32], in_a: Span, b: &[u32], in_b: Span, out: &mut Vec<Change>) {
    let (before_a, before_b) = (span(in_a.from, shared.a), span(in_b.from, shared.b));
    find_diff(a, before_a, b, before_b, out);
    let after_a = span(shared.a + shared.len, in_a.to);
    find_diff(a, after_a, b, span(shared.b + shared.len, in_b.to), out);
}

/// Myers 1986, "An O(ND) Difference Algorithm and Its Variations".
fn find_snake(a: &[u32], in_a: Span, b: &[u32], in_b: Span, out: &mut Vec<Change>) {
    let (len_a, len_b) = (in_a.len(), in_b.len());
    let least = len_a.min(len_b);
    if least > SCAN_LIMIT * 64 {
        return out.push(change(in_a, in_b));
    }
    if least > SCAN_LIMIT * 16 {
        return crude_match(a, in_a, b, in_b, out);
    }
    let off = (len_a + len_b).div_ceil(2);
    let (mut ahead, mut back) = (Frontier::new(off), Frontier::new(off));
    // A place can be before the start of a span, or of the whole text.
    let is_same = |at_a: i64, at_b: i64| {
        let at = |text: &[u32], i: i64| usize::try_from(i).ok().and_then(|i| text.get(i).copied());
        at(a, at_a).is_some_and(|part| at(b, at_b) == Some(part))
    };
    let from = (in_a.from as i64, in_b.from as i64);
    let to = (in_a.to as i64, in_b.to as i64);
    let lens = (len_a as i64, len_b as i64);
    let is_odd = len_a.abs_diff(len_b) % 2 != 0;
    for depth in 0..off {
        if depth > SCAN_LIMIT {
            return crude_match(a, in_a, b, in_b, out);
        }
        let match_ahead = |x, y| is_same(from.0 + x, from.1 + y);
        let match_back = |x, y| is_same(to.0 - x - 1, to.1 - y - 1);
        let split = ahead
            .advance(depth, lens, is_odd.then_some(&back), false, match_ahead)
            .or_else(|| {
                let other = (!is_odd).then_some(&ahead);
                back.advance(depth, lens, other, true, match_back)
            });
        if let Some((x, y)) = split {
            let shared = Shared {
                a: in_a.from + x as usize,
                b: in_b.from + y as usize,
                len: 0,
            };
            return around(shared, a, in_a, b, in_b, out);
        }
    }
    out.push(change(in_a, in_b));
}

struct Frontier {
    vec: Vec<i64>,
    off: i64,
    start: i64,
    end: i64,
}

impl Frontier {
    fn new(off: usize) -> Frontier {
        let mut vec = vec![-1; off * 2 + 1];
        vec[off + 1] = 0;
        let off = off as i64;
        let (start, end) = (0, 0);
        Frontier {
            vec,
            off,
            start,
            end,
        }
    }

    fn at(&self, i: i64) -> i64 {
        self.vec[i as usize]
    }

    /// Where the two halves of the search meet, if they do.
    fn advance(
        &mut self,
        depth: usize,
        (len_x, len_y): (i64, i64),
        other: Option<&Frontier>,
        is_back: bool,
        is_same: impl Fn(i64, i64) -> bool,
    ) -> Option<(i64, i64)> {
        let depth = depth as i64;
        let mut k = -depth + self.start;
        while k <= depth - self.end {
            let off = self.off + k;
            let is_down = k == -depth || (k != depth && self.at(off - 1) < self.at(off + 1));
            let mut x = match is_down {
                true => self.at(off + 1),
                false => self.at(off - 1) + 1,
            };
            let mut y = x - k;
            while x < len_x && y < len_y && is_same(x, y) {
                x += 1;
                y += 1;
            }
            self.vec[off as usize] = x;
            if x > len_x {
                self.end += 2;
            } else if y > len_y {
                self.start += 2;
            } else if let Some(other) = other {
                let off_other = self.off + (len_x - len_y) - k;
                if (0..self.off * 2).contains(&off_other) && other.at(off_other) != -1 {
                    let x_other = other.at(off_other);
                    if x >= len_x - x_other {
                        return Some(match is_back {
                            false => (x, y),
                            true => (x_other, self.off + x_other - off_other),
                        });
                    }
                }
            }
            k += 2;
        }
        None
    }
}

fn common_prefix(a: &[u32], in_a: Span, b: &[u32], in_b: Span) -> usize {
    // As there: `from_a` with `to_b`, not `from_b`.
    if in_a.from == in_b.to {
        return 0;
    }
    let both = in_a.of(a).iter().zip(in_b.of(b));
    both.take_while(|(a, b)| a == b).count()
}

fn common_suffix(a: &[u32], in_a: Span, b: &[u32], in_b: Span) -> usize {
    let both = in_a.of(a).iter().rev().zip(in_b.of(b).iter().rev());
    both.take_while(|(a, b)| a == b).count()
}

fn position(text: &[u32], part: &[u32], from: usize) -> Option<usize> {
    let mut places = text.get(from..)?.windows(part.len());
    places.position(|place| place == part).map(|at| from + at)
}

/// `a` is the longer one.
fn find_match(
    a: &[u32],
    in_a: Span,
    b: &[u32],
    in_b: Span,
    mut size: usize,
    least: Option<usize>,
) -> Option<Shared> {
    let mut best: Option<Shared> = None;
    loop {
        if best.is_some() || least.is_some_and(|least| size < least) {
            return best;
        }
        let mut start = in_a.from + size;
        while start + size < in_a.to {
            let end = start + size;
            let mut next = 0;
            while let Some(found) = position(in_b.of(b), &a[start..end], next) {
                let at = in_b.from + found;
                let after = common_prefix(a, span(end, in_a.to), b, span(at + size, in_b.to));
                let before = common_suffix(a, span(in_a.from, start), b, span(in_b.from, at));
                let len = size + after + before;
                if best.is_none_or(|best| best.len < len) {
                    best = Some(Shared {
                        a: start - before,
                        b: at - before,
                        len,
                    });
                }
                next = found + 1;
            }
            start = end;
        }
        if least.is_none() {
            return best;
        }
        size /= 2;
    }
}

/// Something shared that is at least half as long as the longer one.
fn half_match(a: &[u32], in_a: Span, b: &[u32], in_b: Span) -> Option<Shared> {
    if in_a.len() < in_b.len() {
        return half_match(b, in_b, a, in_a).map(Shared::swapped);
    }
    if in_a.len() < 4 || in_b.len() * 2 < in_a.len() {
        return None;
    }
    find_match(a, in_a, b, in_b, in_a.len() / 4, None)
}

fn crude_match(a: &[u32], in_a: Span, b: &[u32], in_b: Span, out: &mut Vec<Change>) {
    let shared = match in_a.len() < in_b.len() {
        true => find_match(b, in_b, a, in_a, in_a.len() / 6, Some(50)).map(Shared::swapped),
        false => find_match(a, in_a, b, in_b, in_b.len() / 6, Some(50)),
    };
    match shared {
        Some(shared) => around(shared, a, in_a, b, in_b, out),
        None => out.push(change(in_a, in_b)),
    }
}

fn merge_adjacent(changes: Vec<Change>) -> Vec<Change> {
    let mut merged: Vec<Change> = Vec::with_capacity(changes.len());
    for change in changes {
        match merged.last_mut() {
            Some(last) if last.to_a >= change.from_a && last.to_b >= change.from_b => {
                last.to_a = change.to_a;
                last.to_b = change.to_b;
            }
            _ => merged.push(change),
        }
    }
    merged
}

/// Trims changes, and moves them over what is next to them if that joins them
/// to another.
fn normalize(a: &[u32], b: &[u32], mut changes: Vec<Change>) -> Vec<Change> {
    loop {
        changes = merge_adjacent(changes);
        let mut has_moved = false;
        for i in 0..changes.len() {
            let mut now = changes[i];
            let sides = |c: Change| (span(c.from_a, c.to_a), span(c.from_b, c.to_b));
            let (in_a, in_b) = sides(now);
            let prefix = common_prefix(a, in_a, b, in_b);
            now.from_a += prefix;
            now.from_b += prefix;
            let (in_a, in_b) = sides(now);
            let suffix = common_suffix(a, in_a, b, in_b);
            now.to_a -= suffix;
            now.to_b -= suffix;
            changes[i] = now;
            let (in_a, in_b) = sides(now);
            if in_a.len() > 0 && in_b.len() > 0 {
                continue;
            }
            let last_end = if i > 0 { changes[i - 1].to_a } else { 0 };
            let next_start = changes.get(i + 1).map_or(a.len(), |next| next.from_a);
            let (before, after) = (now.from_a - last_end, next_start - now.to_a);
            if before == 0 || after == 0 {
                continue;
            }
            let text = if in_a.len() > 0 {
                in_a.of(a)
            } else {
                in_b.of(b)
            };
            if text.ends_with(&a[last_end..now.from_a]) {
                changes[i] = Change {
                    from_a: now.from_a - before,
                    to_a: now.to_a - before,
                    from_b: now.from_b - before,
                    to_b: now.to_b - before,
                };
                has_moved = true;
            } else if text.starts_with(&a[now.to_a..next_start]) {
                changes[i] = Change {
                    from_a: now.from_a + after,
                    to_a: now.to_a + after,
                    from_b: now.from_b + after,
                    to_b: now.to_b + after,
                };
                has_moved = true;
            }
        }
        if !has_moved {
            return changes;
        }
    }
}
