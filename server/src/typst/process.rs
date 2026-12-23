//! Compiles and parses in processes of their own. A document can nest deeply
//! enough to overflow the stack, ask for more memory than there is, or loop
//! forever, and Typst can't be stopped from inside; a process can be, and
//! takes nothing else down with it.

use std::{
    collections::BTreeMap,
    ffi::OsString,
    io::{BufRead, Write},
    path::PathBuf,
    process::Stdio,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail};
use git2::Oid;
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    process::{Child, ChildStdin, ChildStdout, Command},
    sync::Semaphore,
};

use super::{
    PackageCache,
    export::{self, Compiled, ExportError, PagePlace, SourcePlace},
};

/// The server's first argument when it is started to read Typst.
pub const COMMAND: &str = "typst-job";

const MEMORY_LIMIT: u64 = 1 << 30;
/// Set here so that how deeply a document may nest doesn't depend on the machine.
const STACK: usize = 64 << 20;
const AT_ONCE: usize = 2;
/// How many processes stay with their document compiled, so that the next jump
/// in it is instant, how much memory they may hold together, and for how long
/// they stay after the last one.
const KEPT: usize = 4;
const KEPT_MEMORY: u64 = 1 << 30;
const KEEP_FOR: Duration = Duration::from_secs(5 * 60);
/// What fetching packages may need from the environment. The rest, which
/// holds the server's secrets, stays out of the process.
const ENVIRONMENT: [&str; 10] = [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
    "NO_PROXY",
    "no_proxy",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
];

#[derive(Serialize, Deserialize)]
pub enum Task {
    Pdf,
    /// Only compiles, so that the jumps that follow don't have to.
    Prepare,
    SourceAt(PagePlace),
    PageOf(SourcePlace),
    /// Only parses the file, for the strings in it.
    Strings,
}

pub struct Request {
    pub repo: PathBuf,
    pub packages: PathBuf,
    pub job: Job,
}

#[derive(Serialize, Deserialize)]
pub struct Job {
    pub commit: String,
    pub main: String,
    pub utc_offset: i16,
    pub task: Task,
}

/// One line of the process's output. A PDF follows it as is.
#[derive(Serialize, Deserialize)]
enum Reply {
    Done(Value),
    Document(Value),
    Failed(String),
}

pub enum Failure {
    /// The document has these errors.
    Document(Value),
    /// The document can't be compiled within the limits; the message is for the person.
    Limit(&'static str),
    Other(anyhow::Error),
}

impl<E: Into<anyhow::Error>> From<E> for Failure {
    fn from(e: E) -> Self {
        Self::Other(e.into())
    }
}

/// A running Typst process, which does one job after another.
struct Process {
    child: Child,
    jobs: ChildStdin,
    replies: BufReader<ChildStdout>,
}

impl Process {
    fn start(request: &Request) -> Result<Self> {
        let mut child = Command::new(std::env::current_exe()?)
            .arg(COMMAND)
            .arg(&request.repo)
            .arg(&request.packages)
            .env_clear()
            .envs(
                ENVIRONMENT
                    .iter()
                    .filter_map(|k| Some((k, std::env::var_os(k)?))),
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .context("starting the Typst process")?;
        Ok(Self {
            jobs: child.stdin.take().context("no stdin")?,
            replies: BufReader::new(child.stdout.take().context("no stdout")?),
            child,
        })
    }

    /// How many bytes of memory it holds; where that can't be read, the most it could.
    fn memory(&self) -> u64 {
        let read = || {
            let status = std::fs::read_to_string(format!("/proc/{}/status", self.child.id()?));
            let status = status.ok()?;
            let held = status.lines().find_map(|l| l.strip_prefix("VmRSS:"))?;
            let kib: u64 = held.trim().strip_suffix("kB")?.trim().parse().ok()?;
            Some(kib * 1024)
        };
        read().unwrap_or(MEMORY_LIMIT)
    }

    /// The reply to one job, or `None` if the process ended instead.
    async fn ask(&mut self, job: &Job) -> Result<Option<Reply>> {
        let mut line = serde_json::to_vec(job)?;
        line.push(b'\n');
        // When this fails the process has ended, and so has its output.
        let _ = self.jobs.write_all(&line).await;
        let mut reply = Vec::new();
        self.replies.read_until(b'\n', &mut reply).await?;
        if reply.last() != Some(&b'\n') {
            let status = self.child.wait().await?;
            tracing::warn!(main = %job.main, "the Typst process ended with {status}");
            return Ok(None);
        }
        Ok(Some(serde_json::from_slice(&reply)?))
    }
}

async fn within<T>(timeout: Duration, work: impl Future<Output = Result<T>>) -> Result<T, Failure> {
    match tokio::time::timeout(timeout, work).await {
        Ok(done) => Ok(done?),
        Err(_) => Err(Failure::Limit("the document takes too long to compile")),
    }
}

fn answer<T: DeserializeOwned>(reply: Option<Reply>) -> Result<T, Failure> {
    match reply {
        Some(Reply::Done(value)) => Ok(serde_json::from_value(value)?),
        Some(Reply::Document(diagnostics)) => Err(Failure::Document(diagnostics)),
        Some(Reply::Failed(message)) => Err(Failure::Other(anyhow::anyhow!(message))),
        None => Err(Failure::Limit(
            "the document is nested too deeply or needs too much memory to compile",
        )),
    }
}

static RUNNING: Semaphore = Semaphore::const_new(AT_ONCE);

/// Compiles to PDF, in a process that ends with it.
pub async fn pdf(request: &Request, timeout: Duration) -> Result<Vec<u8>, Failure> {
    let _running = RUNNING.acquire().await?;
    let mut process = Process::start(request)?;
    within(timeout, async {
        let reply = process.ask(&request.job).await?;
        let mut pdf = Vec::new();
        if let Some(Reply::Done(_)) = reply {
            // The PDF goes on until the process ends, which it does without more jobs.
            process.jobs.shutdown().await?;
            drop(process.jobs);
            process.replies.read_to_end(&mut pdf).await?;
            // Ended early, it left only part of the PDF.
            let status = process.child.wait().await?;
            if !status.success() {
                tracing::warn!(main = %request.job.main, "the Typst process ended with {status}");
                return Ok((None, pdf));
            }
        }
        Ok((reply, pdf))
    })
    .await
    .and_then(|(reply, pdf)| answer::<Value>(reply).map(|_| pdf))
}

/// One check at a time, so that PDFs and jumps never wait for more than one of its documents.
static CHECKING: Semaphore = Semaphore::const_new(1);
/// How long one check may go on; what is left by then stays unchecked.
const CHECK_FOR: Duration = Duration::from_secs(20);

/// A document that compiled before and doesn't any more.
#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub struct BrokenDocument {
    pub path: String,
    #[ts(as = "super::export::Diagnostic")]
    pub error: Value,
}

#[derive(Default, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct Checked {
    pub broken: Vec<BrokenDocument>,
    /// How many documents there was no time for.
    #[ts(type = "number")]
    pub unchecked: usize,
}

/// A document to check, and what it was called before.
pub struct Document {
    pub path: String,
    pub was: String,
}

/// Which of `documents` compile at `before` and not at `after`.
pub async fn check(
    repo: PathBuf,
    packages: PathBuf,
    (before, after): (Oid, Oid),
    documents: Vec<Document>,
    timeout: Duration,
) -> Result<Checked> {
    let _checking = CHECKING.acquire().await?;
    let until = Instant::now() + CHECK_FOR;
    let mut process = None;
    let mut checked = Checked::default();
    for Document { path, was } in documents {
        let mut compile = async |commit: Oid, main: &str| -> Result<Option<Result<(), Value>>> {
            let request = Request {
                repo: repo.clone(),
                packages: packages.clone(),
                job: Job {
                    commit: commit.to_string(),
                    main: main.to_owned(),
                    utc_offset: 0,
                    task: Task::Prepare,
                },
            };
            let _running = RUNNING.acquire().await?;
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Ok(None);
            }
            let compiled = within(timeout.min(left), async {
                // Only goes back once it has answered: one given up on must not get another job.
                let mut running = match process.take() {
                    Some(running) => running,
                    None => Process::start(&request)?,
                };
                let reply = running.ask(&request.job).await?;
                if reply.is_some() && running.memory() < MEMORY_LIMIT / 2 {
                    process = Some(running);
                }
                Ok(reply)
            });
            match compiled.await.and_then(answer::<Value>) {
                Ok(_) => Ok(Some(Ok(()))),
                Err(Failure::Document(errors)) => {
                    let errors = errors.as_array().cloned().unwrap_or_default();
                    let first = errors.into_iter().find(|e| e["severity"] == "error");
                    Ok(Some(Err(first.unwrap_or_default())))
                }
                Err(Failure::Limit(_)) if Instant::now() >= until => Ok(None),
                Err(Failure::Limit(message)) => Ok(Some(Err(serde_json::json!({
                    "severity": "error", "path": null, "line": null, "message": message, "hints": [],
                })))),
                Err(Failure::Other(e)) => Err(e),
            }
        };
        let error = match compile(after, &path).await? {
            Some(Ok(())) => continue,
            Some(Err(error)) => error,
            None => {
                checked.unchecked += 1;
                continue;
            }
        };
        match compile(before, &was).await? {
            Some(Ok(())) => checked.broken.push(BrokenDocument { path, error }),
            Some(Err(_)) => {}
            None => checked.unchecked += 1,
        }
    }
    Ok(checked)
}

/// Not `RUNNING`, so that reading files never waits for a document to compile.
static READING: Semaphore = Semaphore::const_new(AT_ONCE);

/// The strings in each of the Typst files at `paths`. One nested too deeply to parse has none.
pub async fn strings(
    repo: PathBuf,
    packages: PathBuf,
    commit: Oid,
    paths: Vec<String>,
    timeout: Duration,
) -> Result<BTreeMap<String, Vec<String>>, Failure> {
    let _reading = READING.acquire().await?;
    let replies = within(timeout, async {
        let mut process = None;
        let mut replies = BTreeMap::new();
        for path in paths {
            let request = Request {
                repo: repo.clone(),
                packages: packages.clone(),
                job: Job {
                    commit: commit.to_string(),
                    main: path,
                    utc_offset: 0,
                    task: Task::Strings,
                },
            };
            let mut running = match process.take() {
                Some(running) => running,
                None => Process::start(&request)?,
            };
            if let Some(reply) = running.ask(&request.job).await? {
                process = Some(running);
                replies.insert(request.job.main, reply);
            }
        }
        Ok(replies)
    });
    let replies = replies.await?.into_iter();
    replies
        .map(|(path, reply)| Ok((path, answer(Some(reply))?)))
        .collect()
}

/// The process that has a document compiled. Jobs for the same one take turns,
/// so a click made while it is being prepared waits for that.
struct Kept {
    repo: PathBuf,
    main: String,
    used: Instant,
    /// What the process held after its last job, in bytes.
    memory: u64,
    process: Arc<tokio::sync::Mutex<Option<Process>>>,
}

static ALL_KEPT: Mutex<Vec<Kept>> = Mutex::new(Vec::new());

fn kept(request: &Request) -> Arc<tokio::sync::Mutex<Option<Process>>> {
    let mut all = ALL_KEPT.lock().unwrap();
    let known = all
        .iter()
        .position(|k| k.repo == request.repo && k.main == request.job.main);
    let mut found = match known {
        Some(i) => all.remove(i),
        None => Kept {
            repo: request.repo.clone(),
            main: request.job.main.clone(),
            used: Instant::now(),
            memory: 0,
            process: Arc::default(),
        },
    };
    found.used = Instant::now();
    let process = found.process.clone();
    // The last one used is at the end.
    all.push(found);
    if all.len() > KEPT {
        all.remove(0);
    }
    process
}

/// Notes what a process holds after a job, and ends the ones used longest ago
/// when all of them together hold too much.
fn measured(process: &Arc<tokio::sync::Mutex<Option<Process>>>, memory: u64) {
    let mut all = ALL_KEPT.lock().unwrap();
    if let Some(kept) = all.iter_mut().find(|k| Arc::ptr_eq(&k.process, process)) {
        kept.memory = memory;
    }
    let mut held: u64 = all.iter().map(|k| k.memory).sum();
    while held > KEPT_MEMORY {
        held -= all.remove(0).memory;
    }
}

/// What the task found, from a process that stays for the next one.
pub async fn ask<T: DeserializeOwned>(request: &Request, timeout: Duration) -> Result<T, Failure> {
    let kept = kept(request);
    let mut slot = kept.lock().await;
    let _running = RUNNING.acquire().await?;
    let reply = within(timeout, async {
        // Out of its slot meanwhile: one that is given up on must not get another job.
        if let Some(mut process) = slot.take()
            && let Some(reply) = process.ask(&request.job).await?
        {
            return Ok(Some((process, reply)));
        }
        // It may have ended because of the jobs before this one.
        let mut process = Process::start(request)?;
        let reply = process.ask(&request.job).await?;
        Ok(reply.map(|reply| (process, reply)))
    })
    .await?;
    let reply = reply.map(|(process, reply)| {
        let memory = process.memory();
        *slot = Some(process);
        measured(&kept, memory);
        reply
    });
    tokio::spawn(async {
        tokio::time::sleep(KEEP_FOR).await;
        ALL_KEPT
            .lock()
            .unwrap()
            .retain(|k| k.used.elapsed() < KEEP_FOR);
    });
    answer(reply)
}

/// The process's side: does the jobs that come in on stdin, one per line, for
/// the repository its arguments name, and writes the answers to stdout.
pub fn main(args: std::env::ArgsOs) -> Result<()> {
    limit(libc::RLIMIT_DATA, MEMORY_LIMIT)?;
    limit(libc::RLIMIT_CORE, 0)?;
    let args: Vec<_> = args.collect();
    std::thread::Builder::new()
        .stack_size(STACK)
        .spawn(move || work(args))?
        .join()
        .unwrap_or_else(|_| bail!("the compiler panicked"))
}

fn work(args: Vec<OsString>) -> Result<()> {
    let mut args = args.into_iter();
    let mut next = || args.next().context("missing argument");
    let (repo, packages) = (PathBuf::from(next()?), PathBuf::from(next()?));
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()?;
    let packages = PackageCache::new(packages);
    let mut compiled = None;
    for line in std::io::stdin().lock().lines() {
        let request: Job = serde_json::from_str(&line?)?;
        let job = export::Job {
            repo: &repo,
            commit: request.commit.parse()?,
            main: request.main,
            utc_offset: request.utc_offset,
            packages: &packages,
            runtime: runtime.handle(),
        };
        let mut pdf = Vec::new();
        let reply = match answer_to(&job, &request.task, &mut compiled, &mut pdf) {
            Ok(value) => Reply::Done(value),
            Err(ExportError::Document(diagnostics)) => {
                Reply::Document(serde_json::json!(diagnostics))
            }
            Err(ExportError::Other(e)) => Reply::Failed(format!("{e:#}")),
        };
        let mut out = std::io::stdout().lock();
        serde_json::to_writer(&mut out, &reply)?;
        out.write_all(b"\n")?;
        out.write_all(&pdf)?;
        out.flush()?;
    }
    Ok(())
}

/// The last document compiled, and what it was compiled from.
type Last<'a> = Option<((Oid, String, i16), Compiled<'a>)>;

fn answer_to<'a>(
    job: &export::Job<'a>,
    task: &Task,
    last: &mut Last<'a>,
    pdf: &mut Vec<u8>,
) -> Result<Value, ExportError> {
    Ok(match task {
        Task::Pdf => {
            *pdf = export::pdf(compiled(job, last)?)?;
            Value::Null
        }
        Task::Prepare => {
            compiled(job, last)?;
            Value::Null
        }
        Task::SourceAt(place) => {
            serde_json::json!(export::source_at(compiled(job, last)?, place))
        }
        Task::PageOf(place) => serde_json::json!(export::page_of(compiled(job, last)?, place)),
        Task::Strings => serde_json::json!(export::strings(job)?),
    })
}

fn compiled<'l, 'a>(
    job: &export::Job<'a>,
    last: &'l mut Last<'a>,
) -> Result<&'l Compiled<'a>, ExportError> {
    let of = (job.commit, job.main.clone(), job.utc_offset);
    let compiled = match last.take() {
        Some((from, compiled)) if from == of => compiled,
        old => {
            drop(old);
            job.compile()?
        }
    };
    Ok(&last.insert((of, compiled)).1)
}

/// Lowers a limit to `value`; one that is lower already stays.
fn limit(resource: libc::__rlimit_resource_t, value: u64) -> Result<()> {
    let mut limit = libc::rlimit {
        rlim_cur: 0,
        rlim_max: 0,
    };
    // SAFETY: `limit` is a valid rlimit for the length of both calls.
    let done = unsafe {
        libc::getrlimit(resource, &mut limit) == 0 && {
            limit.rlim_cur = limit.rlim_cur.min(value);
            limit.rlim_max = limit.rlim_max.min(value);
            libc::setrlimit(resource, &limit) == 0
        }
    };
    if !done {
        bail!("setting a limit: {}", std::io::Error::last_os_error());
    }
    Ok(())
}
