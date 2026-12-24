//! The Typst compiler over a session's files at one commit: PDF export,
//! jumping between a place in the source and a place on a page, and the
//! strings in a file. Any of it can overflow the stack, so it only runs in the
//! processes that `process` starts.

use std::{
    collections::{HashMap, HashSet},
    io::Read,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
};

use ::typst::{
    Library, LibraryExt, World,
    diag::{FileError, FileResult, PackageError, Severity, SourceDiagnostic},
    foundations::{Bytes, Datetime, NativeElement},
    introspection::{Location, Tag},
    layout::{Abs, Frame, FrameItem, PagedDocument, Point, Transform},
    model::{FigureCaption, FigureElem, HeadingElem, OutlineEntry},
    syntax::{
        FileId, Lines, LinkedNode, Side, Source, Span, SyntaxKind, SyntaxNode, ast,
        package::PackageSpec,
    },
    text::{Font, FontBook, Glyph},
    utils::LazyHash,
};
use git2::{Oid, Repository};
use serde::Serialize;
use time::OffsetDateTime;
use tokio::runtime::Handle;
use typst_ide::{IdeWorld, Jump};

use super::PackageCache;
use crate::git::ops;

#[derive(Debug, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct Diagnostic {
    pub severity: &'static str,
    pub path: Option<String>,
    /// Counted from 1.
    #[ts(type = "number | null")]
    pub line: Option<usize>,
    pub message: String,
    pub hints: Vec<String>,
}

pub enum ExportError {
    /// The document doesn't compile; these are Typst's errors.
    Document(Vec<Diagnostic>),
    Other(anyhow::Error),
}

impl<E: Into<anyhow::Error>> From<E> for ExportError {
    fn from(e: E) -> Self {
        Self::Other(e.into())
    }
}

/// Which session files to compile, and with what.
pub struct Job<'a> {
    pub repo: &'a Path,
    pub commit: Oid,
    pub main: String,
    /// Where `datetime.today()` is, in minutes ahead of UTC.
    pub utc_offset: i16,
    pub packages: &'a PackageCache,
    pub runtime: &'a Handle,
}

/// A document, and the files it was made from.
pub struct Compiled<'a> {
    world: SessionWorld<'a>,
    document: PagedDocument,
}

impl<'a> Job<'a> {
    /// Blocking.
    pub fn compile(&self) -> Result<Compiled<'a>, ExportError> {
        let world = self.world()?;
        let document = compile(&world)?;
        Ok(Compiled { world, document })
    }

    fn world(&self) -> Result<SessionWorld<'a>, ExportError> {
        // Our own handle on the clone: reading objects doesn't need the repository's worker.
        let repo = Repository::open_bare(self.repo)?;
        Ok(SessionWorld {
            main: file_id(&self.main),
            fonts: Fonts::with_workspace(&repo, self.commit)?,
            repo: Mutex::new(repo),
            commit: self.commit,
            utc_offset: self.utc_offset,
            packages: self.packages,
            runtime: self.runtime,
            files: Mutex::default(),
            archives: Mutex::default(),
        })
    }
}

fn file_id(path: &str) -> FileId {
    FileId::new(None, ::typst::syntax::VirtualPath::new(path))
}

fn compile(world: &SessionWorld) -> Result<PagedDocument, ExportError> {
    let compiled = ::typst::compile::<PagedDocument>(world);
    // Typst memoizes across compiles; keep only what recent ones used.
    comemo::evict(10);
    compiled.output.map_err(|errors| {
        ExportError::Document(errors.iter().map(|e| diagnostic(world, e)).collect())
    })
}

/// Blocking.
pub fn pdf(Compiled { world, document }: &Compiled) -> Result<Vec<u8>, ExportError> {
    typst_pdf::pdf(document, &typst_pdf::PdfOptions::default()).map_err(|errors| {
        ExportError::Document(errors.iter().map(|e| diagnostic(world, e)).collect())
    })
}

/// The strings in the file the job names. Blocking.
pub fn strings(job: &Job) -> Result<HashSet<String>, ExportError> {
    let repo = Repository::open_bare(job.repo)?;
    let text = ops::read_file(&repo, job.commit, &job.main)?.unwrap_or_default();
    let mut found = HashSet::new();
    if let Ok(text) = std::str::from_utf8(&text) {
        strings_in(&::typst::syntax::parse(text), &mut found);
    }
    Ok(found)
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

/// A place in a source file; line and column counted from 1. Columns count
/// UTF-16 units, as the editor does, so an emoji takes up two.
#[derive(Debug, Serialize, serde::Deserialize, ts_rs::TS)]
#[ts(export)]
pub struct SourcePlace {
    pub path: String,
    #[ts(type = "number")]
    pub line: usize,
    #[ts(type = "number")]
    pub column: usize,
}

/// A place on a page: the page counted from 1, `x` and `y` in points from its top left.
#[derive(Debug, Serialize, serde::Deserialize, ts_rs::TS)]
#[ts(export)]
pub struct PagePlace {
    #[ts(type = "number")]
    pub page: usize,
    pub x: f64,
    pub y: f64,
}

/// The source that produced what is at `place`, or the text nearest to it when
/// nothing of the workspace's is right there.
pub fn source_at(
    Compiled { world, document }: &Compiled,
    place: &PagePlace,
) -> Option<SourcePlace> {
    let page = document.pages.get(place.page.checked_sub(1)?)?;
    let click = Point::new(Abs::pt(place.x), Abs::pt(place.y));
    let exact = match typst_ide::jump_from_click(world, document, &page.frame, click) {
        // Text that comes from a package has no file to open here.
        Some(Jump::File(id, offset)) if id.package().is_none() => Some((id, offset)),
        _ => None,
    };
    let (id, offset) = exact.or_else(|| nearest_text(world, &page.frame, click))?;
    let source = world.source(id).ok()?;
    let (line, column) = line_column(source.lines(), offset)?;
    Some(SourcePlace {
        path: id.vpath().as_rootless_path().to_string_lossy().into_owned(),
        line: line + 1,
        column: column + 1 + if line == 0 { world.mark(id) } else { 0 },
    })
}

/// How far above or below a line of text a click still counts as meant for it, in points.
const REACH: f64 = 36.0;

/// A letter on a page, and how far it is from a click.
struct Letter<'a> {
    /// Above or below, then to the side: the line that was clicked comes before the ones around it.
    distance: (f64, f64),
    span: (Span, u16),
    /// The run of text it is in, and where in it.
    text: &'a str,
    at: usize,
    /// How much further its end is in the source, if the click was past its middle.
    past: usize,
}

/// The workspace's own text closest to `click`.
fn nearest_text(world: &SessionWorld, frame: &Frame, click: Point) -> Option<(FileId, usize)> {
    let mut letters = Vec::new();
    letters_near(frame, Transform::identity(), click, &mut letters);
    letters.sort_by(|a, b| {
        let (a, b) = (a.distance, b.distance);
        a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1))
    });
    letters.iter().find_map(|letter| {
        let (span, offset) = letter.span;
        if span.is_detached() {
            return written_out(world, letter);
        }
        let id = span.id().filter(|id| id.package().is_none())?;
        let source = world.source(id).ok()?;
        let node = source.find(span)?;
        let range = node.range();
        let at = match node.kind() {
            SyntaxKind::Text | SyntaxKind::MathText => {
                (range.start + usize::from(offset) + letter.past).min(range.end)
            }
            _ => range.start,
        };
        Some((id, at))
    })
}

/// Finds text that Typst has no origin for, such as a title given to a template
/// as a string, by looking for it in the workspace's files, the main one first.
fn written_out(world: &SessionWorld, letter: &Letter) -> Option<(FileId, usize)> {
    let text = letter.text.trim();
    // Shorter text, like a page number, is found in unrelated places.
    if text.chars().count() < 4 {
        return None;
    }
    let mut ids: Vec<FileId> = world.files.lock().unwrap().keys().copied().collect();
    ids.retain(|id| {
        id.package().is_none() && id.vpath().as_rootless_path().extension() == Some("typ".as_ref())
    });
    ids.sort_by_key(|id| (*id != world.main, id.vpath().as_rootless_path().to_owned()));
    ids.into_iter().find_map(|id| {
        let start = world.source(id).ok()?.text().find(text)?;
        let trimmed = letter.text.len() - letter.text.trim_start().len();
        let within = (letter.at + letter.past).saturating_sub(trimmed);
        Some((id, start + within.min(text.len())))
    })
}

fn letters_near<'a>(
    frame: &'a Frame,
    to_page: Transform,
    click: Point,
    letters: &mut Vec<Letter<'a>>,
) {
    for (pos, item) in frame.items() {
        match item {
            FrameItem::Group(group) => {
                let to_page = to_page
                    .pre_concat(Transform::translate(pos.x, pos.y))
                    .pre_concat(group.transform);
                letters_near(&group.frame, to_page, click, letters);
            }
            FrameItem::Text(text) => {
                // Glyphs go from left to right, so right-to-left text has its last letter first.
                let start_of = |glyph: Option<&Glyph>| glyph.map(|glyph| glyph.range().start);
                let is_reversed = start_of(text.glyphs.first()) > start_of(text.glyphs.last());
                let mut x = pos.x;
                for glyph in &text.glyphs {
                    let (left, right) = (x, x + glyph.x_advance.at(text.size));
                    x = right;
                    let (top, bottom) = (pos.y - text.size, pos.y);
                    // The text can be turned or mirrored on the page.
                    let corners = [(left, top), (right, top), (right, bottom), (left, bottom)]
                        .map(|(x, y)| Point::new(x, y).transform(to_page));
                    let (down, across) = gaps(click, corners);
                    if down > REACH {
                        continue;
                    }
                    let from_side = |x| {
                        let side = Point::new(x, (top + bottom) / 2.0).transform(to_page);
                        (click - side).hypot()
                    };
                    let (start, end) = if is_reversed {
                        (right, left)
                    } else {
                        (left, right)
                    };
                    letters.push(Letter {
                        distance: (down, across),
                        span: glyph.span,
                        text: &text.text,
                        at: glyph.range().start,
                        past: if from_side(end) < from_side(start) {
                            glyph.range().len()
                        } else {
                            0
                        },
                    });
                }
            }
            _ => {}
        }
    }
}

/// How far `click` is above or below the box with these corners, given in order around it,
/// and how far to its side at the box's nearest height, in points.
fn gaps(click: Point, corners: [Point; 4]) -> (f64, f64) {
    let click = (click.x.to_pt(), click.y.to_pt());
    let corners = corners.map(|corner| (corner.x.to_pt(), corner.y.to_pt()));
    let low = corners.iter().map(|c| c.1).fold(f64::INFINITY, f64::min);
    let high = corners
        .iter()
        .map(|c| c.1)
        .fold(f64::NEG_INFINITY, f64::max);
    let row = click.1.clamp(low, high);

    // Where the box starts and ends at that height.
    let (mut start, mut end) = (f64::INFINITY, f64::NEG_INFINITY);
    for (i, &a) in corners.iter().enumerate() {
        let b = corners[(i + 1) % corners.len()];
        if row < a.1.min(b.1) || row > a.1.max(b.1) {
            continue;
        }
        let xs = if a.1 == b.1 {
            [a.0, b.0]
        } else {
            [a.0 + (b.0 - a.0) * (row - a.1) / (b.1 - a.1); 2]
        };
        start = xs.into_iter().fold(start, f64::min);
        end = xs.into_iter().fold(end, f64::max);
    }
    let across = (start - click.0).max(click.0 - end).max(0.0);
    ((row - click.1).abs(), across)
}

/// The line and column of a byte, both counted from 0.
fn line_column(lines: &Lines<String>, byte: usize) -> Option<(usize, usize)> {
    let line = lines.byte_to_line(byte)?;
    let start = lines.byte_to_utf16(lines.line_to_byte(line)?)?;
    Some((line, lines.byte_to_utf16(byte)? - start))
}

/// The byte at a line and column, if the line is that long.
fn byte_at(lines: &Lines<String>, line: usize, column: usize) -> Option<usize> {
    let range = lines.line_to_range(line)?;
    let byte = lines.utf16_to_byte(lines.byte_to_utf16(range.start)? + column)?;
    (byte <= range.end).then_some(byte)
}

/// Where the text at `place` ends up on the pages, if anywhere.
pub fn page_of(Compiled { world, document }: &Compiled, place: &SourcePlace) -> Option<PagePlace> {
    let id = file_id(&place.path);
    // `written_out` looks through the files that were read, so another one must not become one of them.
    if !world.files.lock().unwrap().contains_key(&id) {
        return None;
    }
    let source = world.source(id).ok()?;
    let line = place.line.saturating_sub(1);
    let before = 1 + if line == 0 { world.mark(id) } else { 0 };
    let cursor = byte_at(source.lines(), line, place.column.saturating_sub(before))?;
    let span = text_span(&source, cursor)?;
    // A heading or a caption is also shown in the table of contents, and maybe in
    // page headers. The one meant is where the element itself is.
    let mut search = Search {
        span,
        element: outlined_at(document, &source, span),
        caption: None,
        inside: 0,
        entry: None,
        found: None,
    };
    for (page, number) in document.pages.iter().zip(1..) {
        search.look(&page.frame, number, Transform::identity());
    }
    search.found.map(|(_, page, point)| PagePlace {
        page,
        x: point.x.to_pt(),
        y: point.y.to_pt(),
    })
}

/// The text at the cursor.
fn text_span(source: &Source, cursor: usize) -> Option<Span> {
    let root = LinkedNode::new(source.root());
    [Side::Before, Side::After]
        .into_iter()
        .filter_map(|side| root.leaf_at(cursor, side))
        .find(|node| matches!(node.kind(), SyntaxKind::Text | SyntaxKind::MathText))
        .map(|node| node.span())
}

/// Finds where the text from `span` starts on the pages, looking in order.
struct Search {
    span: Span,
    /// The heading or figure that has the text.
    element: Option<Location>,
    /// The figure's caption; a floating one is laid out away from its figure.
    caption: Option<Location>,
    /// How many of the two the look is in.
    inside: usize,
    /// The entry of a table of contents or list of figures the look is in.
    entry: Option<Location>,
    /// The first of the best kind so far, with its page.
    found: Option<(Shown, usize, Point)>,
}

/// Where text is shown, best first.
#[derive(Clone, Copy, PartialEq, PartialOrd)]
enum Shown {
    InElement,
    Elsewhere,
    InOutline,
}

impl Search {
    fn pass(&mut self, tag: &Tag) {
        if self.entry.is_some() {
            // An entry can show the whole caption, tags and all.
            if matches!(tag, Tag::End(..)) && self.entry == Some(tag.location()) {
                self.entry = None;
            }
            return;
        }
        if let Tag::Start(content, _) = tag
            && content.is::<OutlineEntry>()
        {
            self.entry = Some(tag.location());
            return;
        }
        if self.element.is_none() {
            return;
        }
        if let Tag::Start(content, _) = tag
            && let Some(caption) = content.to_packed::<FigureCaption>()
            && caption.figure_location.flatten() == self.element
        {
            self.caption = Some(tag.location());
        }
        if [self.element, self.caption].contains(&Some(tag.location())) {
            match tag {
                Tag::Start(..) => self.inside += 1,
                Tag::End(..) => self.inside = self.inside.saturating_sub(1),
            }
        }
    }

    fn look(&mut self, frame: &Frame, page: usize, to_page: Transform) {
        for (at, item) in frame.items() {
            match item {
                FrameItem::Group(group) => {
                    let to_group = Transform::translate(at.x, at.y).pre_concat(group.transform);
                    self.look(&group.frame, page, to_page.pre_concat(to_group));
                }
                FrameItem::Tag(tag) => self.pass(tag),
                FrameItem::Text(text) => {
                    let mut x = Abs::zero();
                    for glyph in &text.glyphs {
                        if glyph.span.0 == self.span {
                            let shown = match (self.entry, self.inside) {
                                (Some(_), _) => Shown::InOutline,
                                (None, 0) => Shown::Elsewhere,
                                (None, _) => Shown::InElement,
                            };
                            if self.found.is_none_or(|(best, ..)| shown < best) {
                                let point = Point::new(at.x + x, at.y).transform(to_page);
                                self.found = Some((shown, page, point));
                            }
                            break;
                        }
                        x += glyph.x_advance.at(text.size);
                    }
                }
                _ => {}
            }
        }
    }
}

/// The innermost heading or figure whose source contains `span`.
fn outlined_at(document: &PagedDocument, source: &Source, span: Span) -> Option<Location> {
    let text = source.range(span)?;
    let elements = [HeadingElem::ELEM, FigureElem::ELEM]
        .map(|element| document.introspector.query(&element.select()));
    elements
        .iter()
        .flatten()
        .filter(|element| element.span().id() == Some(source.id()))
        .filter_map(|element| {
            let range = source.range(element.span())?;
            let contains = range.start <= text.start && text.end <= range.end;
            contains.then_some((range.len(), element.location()?))
        })
        .min_by_key(|(len, _)| *len)
        .map(|(_, location)| location)
}

/// The line a byte is on in a data file, counted from 0. Lines end in `\n`,
/// `\r\n` or `\r`; the CSV reader puts the start of a row after `\r\n` on its `\n`.
fn line_of(bytes: &[u8], at: usize) -> usize {
    let before = &bytes[..at.min(bytes.len())];
    let ends_line = |&(i, &byte): &(usize, &u8)| {
        byte == b'\n' || (byte == b'\r' && before.get(i + 1) != Some(&b'\n'))
    };
    before.iter().enumerate().filter(ends_line).count()
}

fn diagnostic(world: &SessionWorld, d: &SourceDiagnostic) -> Diagnostic {
    let location = d.span.id().and_then(|id| {
        let line = match d.span.range() {
            // An error in a data file, like a missing comma in JSON, is a place in its bytes.
            Some(range) => world
                .file(id)
                .ok()
                .map(|bytes| line_of(&bytes, range.start)),
            None => {
                let source = world.source(id).ok()?;
                source.lines().byte_to_line(source.range(d.span)?.start)
            }
        };
        let path = id.vpath().as_rootless_path().to_string_lossy().into_owned();
        let path = match id.package() {
            // These are files of the workspace too.
            Some(package) if package.namespace == "local" => {
                format!("{}/{path}", world.local_package_dir(package).ok()?.0)
            }
            Some(package) => format!("{package}: {path}"),
            None => path,
        };
        Some((path, line.map(|line| line + 1)))
    });
    Diagnostic {
        severity: match d.severity {
            Severity::Error => "error",
            Severity::Warning => "warning",
        },
        path: location.as_ref().map(|(p, _)| p.clone()),
        line: location.and_then(|(_, l)| l),
        message: d.message.to_string(),
        hints: d.hints.iter().map(|h| h.to_string()).collect(),
    }
}

/// The most faces read from one font collection; real ones have a few dozen.
const MAX_FACES: u32 = 256;

struct Fonts {
    book: LazyHash<FontBook>,
    fonts: Vec<Font>,
}

impl Fonts {
    fn new(fonts: Vec<Font>) -> Self {
        Self {
            book: LazyHash::new(FontBook::from_fonts(&fonts)),
            fonts,
        }
    }

    /// The bundled fonts, parsed once.
    fn bundled() -> Arc<Self> {
        static FONTS: OnceLock<Arc<Fonts>> = OnceLock::new();
        FONTS
            .get_or_init(|| {
                let files = super::fonts().into_iter().map(Bytes::new);
                Arc::new(Self::new(files.flat_map(Font::iter).collect()))
            })
            .clone()
    }

    /// Every font file in the workspace, then the bundled fonts: of two that match equally
    /// well Typst takes the first.
    fn with_workspace(repo: &Repository, commit: Oid) -> anyhow::Result<Arc<Self>> {
        let bundled = Self::bundled();
        let mut fonts = Vec::new();
        for data in ops::read_files(repo, commit, super::is_font)? {
            let data = Bytes::new(data);
            // `Font::iter` trusts the number of faces the file claims to have.
            fonts.extend((0..MAX_FACES).filter_map(|face| Font::new(data.clone(), face)));
        }
        if fonts.is_empty() {
            return Ok(bundled);
        }
        fonts.extend(bundled.fonts.iter().cloned());
        Ok(Arc::new(Self::new(fonts)))
    }
}

fn library() -> &'static LazyHash<Library> {
    static LIBRARY: OnceLock<LazyHash<Library>> = OnceLock::new();
    LIBRARY.get_or_init(|| LazyHash::new(Library::default()))
}

type Archive = HashMap<PathBuf, Vec<u8>>;

struct SessionWorld<'a> {
    main: FileId,
    fonts: Arc<Fonts>,
    repo: Mutex<Repository>,
    commit: Oid,
    utc_offset: i16,
    packages: &'a PackageCache,
    runtime: &'a Handle,
    files: Mutex<HashMap<FileId, FileResult<Bytes>>>,
    /// Unpacked `@preview` packages, by `name-version`.
    archives: Mutex<HashMap<String, Result<Arc<Archive>, PackageError>>>,
}

impl SessionWorld<'_> {
    fn read(&self, id: FileId) -> FileResult<Bytes> {
        let path = id.vpath().as_rootless_path();
        match id.package() {
            None => self.read_from_repo(path),
            Some(spec) if spec.namespace == "local" => {
                let (dir, _) = self
                    .local_package_dir(spec)
                    .map_err(|e| FileError::Other(Some(e.to_string().into())))?;
                self.read_from_repo(&Path::new(&dir).join(path))
            }
            Some(spec) if spec.namespace == "preview" => {
                let archive = self.archive(spec).map_err(FileError::Package)?;
                archive
                    .get(path)
                    .map(|data| Bytes::new(data.clone()))
                    .ok_or_else(|| FileError::NotFound(path.to_owned()))
            }
            Some(spec) => Err(FileError::Package(PackageError::NotFound(spec.clone()))),
        }
    }

    fn local_package_dir(&self, spec: &PackageSpec) -> anyhow::Result<(String, Option<Vec<u8>>)> {
        ops::local_package_dir(&self.repo.lock().unwrap(), self.commit, spec)
    }

    fn read_from_repo(&self, path: &Path) -> FileResult<Bytes> {
        let not_found = || FileError::NotFound(path.to_owned());
        let repo = self.repo.lock().unwrap();
        ops::read_file(&repo, self.commit, path.to_str().ok_or_else(not_found)?)
            .map_err(|e| FileError::Other(Some(e.to_string().into())))?
            .map(|data| Bytes::new(one_side(path, data)))
            .ok_or_else(not_found)
    }

    fn archive(&self, spec: &PackageSpec) -> Result<Arc<Archive>, PackageError> {
        let key = format!("{}-{}", spec.name, spec.version);
        if let Some(known) = self.archives.lock().unwrap().get(&key) {
            return known.clone();
        }
        let loaded = self.load_archive(spec).map(Arc::new);
        self.archives.lock().unwrap().insert(key, loaded.clone());
        loaded
    }

    fn load_archive(&self, spec: &PackageSpec) -> Result<Archive, PackageError> {
        let version = spec.version.to_string();
        let bytes = self
            .runtime
            .block_on(self.packages.archive(&spec.name, &version))
            .map_err(|e| PackageError::NetworkFailed(Some(e.to_string().into())))?
            .ok_or_else(|| PackageError::NotFound(spec.clone()))?;

        let malformed =
            |e: std::io::Error| PackageError::MalformedArchive(Some(e.to_string().into()));
        let mut files = Archive::new();
        let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(bytes.as_slice()));
        for entry in tar.entries().map_err(malformed)? {
            let mut entry = entry.map_err(malformed)?;
            if !entry.header().entry_type().is_file() {
                continue;
            }
            let path = entry.path().map_err(malformed)?.into_owned();
            let mut data = Vec::new();
            entry.read_to_end(&mut data).map_err(malformed)?;
            files.insert(path, data);
        }
        Ok(files)
    }
}

impl IdeWorld for SessionWorld<'_> {
    fn upcast(&self) -> &dyn World {
        self
    }
}

/// Some Windows editors start a file with this. It isn't text to Typst, but the
/// editor counts it as the first line's first character.
const BYTE_ORDER_MARK: &str = "\u{feff}";

impl SessionWorld<'_> {
    /// How many columns a byte order mark takes up on the file's first line.
    fn mark(&self, id: FileId) -> usize {
        self.file(id)
            .is_ok_and(|bytes| bytes.starts_with(BYTE_ORDER_MARK.as_bytes()))
            .into()
    }
}

/// A file for Typst, which knows no conflicts.
fn one_side(path: &Path, data: Vec<u8>) -> Vec<u8> {
    let is_code = path.extension().is_some_and(|extension| extension == "typ");
    match String::from_utf8(data) {
        Ok(text) => ops::mine_only(&text, is_code).into_bytes(),
        Err(not_text) => not_text.into_bytes(),
    }
}

impl World for SessionWorld<'_> {
    fn library(&self) -> &LazyHash<Library> {
        library()
    }

    fn book(&self) -> &LazyHash<FontBook> {
        &self.fonts.book
    }

    fn main(&self) -> FileId {
        self.main
    }

    fn source(&self, id: FileId) -> FileResult<Source> {
        let bytes = self.file(id)?;
        let text = std::str::from_utf8(&bytes).map_err(|_| FileError::InvalidUtf8)?;
        let text = text.strip_prefix(BYTE_ORDER_MARK).unwrap_or(text);
        Ok(Source::new(id, text.to_owned()))
    }

    fn file(&self, id: FileId) -> FileResult<Bytes> {
        if let Some(known) = self.files.lock().unwrap().get(&id) {
            return known.clone();
        }
        let loaded = self.read(id);
        self.files.lock().unwrap().insert(id, loaded.clone());
        loaded
    }

    fn font(&self, index: usize) -> Option<Font> {
        self.fonts.fonts.get(index).cloned()
    }

    fn today(&self, offset: Option<i64>) -> Option<Datetime> {
        let offset = match offset {
            Some(hours) => time::Duration::hours(hours),
            None => time::Duration::minutes(self.utc_offset.into()),
        };
        let now = OffsetDateTime::now_utc() + offset;
        Datetime::from_ymd(now.year(), now.month().into(), now.day())
    }
}
