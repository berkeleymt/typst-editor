//! PDF export: the Typst compiler over a session's files at one commit.

use std::{
    collections::HashMap,
    io::Read,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
};

use ::typst::{
    Library, LibraryExt, World,
    diag::{FileError, FileResult, PackageError, Severity, SourceDiagnostic},
    foundations::{Bytes, Datetime},
    layout::PagedDocument,
    syntax::{FileId, Source, package::PackageSpec},
    text::{Font, FontBook},
    utils::LazyHash,
};
use git2::{Oid, Repository};
use serde::Serialize;
use time::OffsetDateTime;
use tokio::runtime::Handle;

use super::PackageCache;
use crate::git::ops;

#[derive(Debug, Serialize)]
pub struct Diagnostic {
    pub severity: &'static str,
    pub path: Option<String>,
    /// Counted from 1.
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

/// Compiles `main` as it is at `commit` and returns the PDF. Blocking.
pub fn pdf(
    repo: &Path,
    commit: Oid,
    main: &str,
    packages: &PackageCache,
    runtime: &Handle,
) -> Result<Vec<u8>, ExportError> {
    // Our own handle on the clone: reading objects doesn't need the repository's worker.
    let repo = Repository::open_bare(repo)?;
    let world = SessionWorld {
        main: FileId::new(None, ::typst::syntax::VirtualPath::new(main)),
        repo: Mutex::new(repo),
        commit,
        packages,
        runtime,
        files: Mutex::default(),
        archives: Mutex::default(),
    };

    let compiled = ::typst::compile::<PagedDocument>(&world);
    let result = compiled
        .output
        .and_then(|document| typst_pdf::pdf(&document, &typst_pdf::PdfOptions::default()));
    // Typst memoizes across compiles; keep only what recent ones used.
    comemo::evict(10);
    result.map_err(|errors| {
        ExportError::Document(errors.iter().map(|e| diagnostic(&world, e)).collect())
    })
}

fn diagnostic(world: &SessionWorld, d: &SourceDiagnostic) -> Diagnostic {
    let location = d.span.id().and_then(|id| {
        let source = world.source(id).ok()?;
        let line = source.lines().byte_to_line(source.range(d.span)?.start)?;
        let path = id.vpath().as_rootless_path().to_string_lossy().into_owned();
        let path = match id.package() {
            Some(package) => format!("{package}: {path}"),
            None => path,
        };
        Some((path, line + 1))
    });
    Diagnostic {
        severity: match d.severity {
            Severity::Error => "error",
            Severity::Warning => "warning",
        },
        path: location.as_ref().map(|(p, _)| p.clone()),
        line: location.map(|(_, l)| l),
        message: d.message.to_string(),
        hints: d.hints.iter().map(|h| h.to_string()).collect(),
    }
}

struct Fonts {
    book: LazyHash<FontBook>,
    fonts: Vec<Font>,
}

/// Parsed once; the same font files the browser preview loads.
fn fonts() -> &'static Fonts {
    static FONTS: OnceLock<Fonts> = OnceLock::new();
    FONTS.get_or_init(|| {
        let fonts: Vec<Font> = super::fonts()
            .into_iter()
            .flat_map(|data| Font::iter(Bytes::new(data)))
            .collect();
        Fonts {
            book: LazyHash::new(FontBook::from_fonts(&fonts)),
            fonts,
        }
    })
}

fn library() -> &'static LazyHash<Library> {
    static LIBRARY: OnceLock<LazyHash<Library>> = OnceLock::new();
    LIBRARY.get_or_init(|| LazyHash::new(Library::default()))
}

type Archive = HashMap<PathBuf, Vec<u8>>;

struct SessionWorld<'a> {
    main: FileId,
    repo: Mutex<Repository>,
    commit: Oid,
    packages: &'a PackageCache,
    runtime: &'a Handle,
    files: Mutex<HashMap<FileId, FileResult<Bytes>>>,
    /// Unpacked `@preview` packages, by `name-version`.
    archives: Mutex<HashMap<String, Result<std::sync::Arc<Archive>, PackageError>>>,
}

impl SessionWorld<'_> {
    fn read(&self, id: FileId) -> FileResult<Bytes> {
        let path = id.vpath().as_rootless_path();
        match id.package() {
            None => self.read_from_repo(path),
            // `@local` packages are folders in the workspace: `packages/<name>/<version>/`,
            // or `packages/<name>/` for one that isn't versioned by folder.
            Some(spec) if spec.namespace == "local" => {
                let versioned = Path::new("packages")
                    .join(spec.name.as_str())
                    .join(spec.version.to_string());
                let dir = if self.read_from_repo(&versioned.join("typst.toml")).is_ok() {
                    versioned
                } else {
                    Path::new("packages").join(spec.name.as_str())
                };
                self.read_from_repo(&dir.join(path))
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

    fn read_from_repo(&self, path: &Path) -> FileResult<Bytes> {
        let not_found = || FileError::NotFound(path.to_owned());
        let repo = self.repo.lock().unwrap();
        ops::read_file(&repo, self.commit, path.to_str().ok_or_else(not_found)?)
            .map_err(|e| FileError::Other(Some(e.to_string().into())))?
            .map(Bytes::new)
            .ok_or_else(not_found)
    }

    fn archive(&self, spec: &PackageSpec) -> Result<std::sync::Arc<Archive>, PackageError> {
        let key = format!("{}-{}", spec.name, spec.version);
        if let Some(known) = self.archives.lock().unwrap().get(&key) {
            return known.clone();
        }
        let loaded = self.load_archive(spec).map(std::sync::Arc::new);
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

impl World for SessionWorld<'_> {
    fn library(&self) -> &LazyHash<Library> {
        library()
    }

    fn book(&self) -> &LazyHash<FontBook> {
        &fonts().book
    }

    fn main(&self) -> FileId {
        self.main
    }

    fn source(&self, id: FileId) -> FileResult<Source> {
        let bytes = self.file(id)?;
        let text = std::str::from_utf8(&bytes).map_err(|_| FileError::InvalidUtf8)?;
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
        fonts().fonts.get(index).cloned()
    }

    fn today(&self, offset: Option<i64>) -> Option<Datetime> {
        let now = OffsetDateTime::now_utc() + time::Duration::hours(offset.unwrap_or(0));
        Datetime::from_ymd(now.year(), now.month().into(), now.day())
    }
}
