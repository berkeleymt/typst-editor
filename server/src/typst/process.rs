//! Compiles and parses in processes of their own. A document can nest deeply
//! enough to overflow the stack, ask for more memory than there is, or loop
//! forever, and Typst can't be stopped from inside; a process can be, and
//! takes nothing else down with it.

use std::{
    collections::BTreeMap,
    io::{BufRead, Write},
    path::{Path, PathBuf},
    process::{ExitStatus, Stdio},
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
    export::{self, Compiled, Diagnostic, ExportError, PagePlace, SourcePlace},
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
    Document(Vec<Diagnostic>),
    Failed(String),
}

pub enum Failure {
    /// The document has these errors.
    Document(Vec<Diagnostic>),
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
    fn start(repo: &Path, packages: &Path) -> Result<Self> {
        let mut child = Command::new(std::env::current_exe()?)
            .arg(COMMAND)
            .arg(repo)
            .arg(packages)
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

    async fn ask(&mut self, job: &Job) -> Result<Reply, Failure> {
        let mut line = serde_json::to_vec(job)?;
        line.push(b'\n');
        // When this fails the process has ended, and so has its output.
        let _ = self.jobs.write_all(&line).await;
        let mut reply = Vec::new();
        self.replies.read_until(b'\n', &mut reply).await?;
        if !reply.ends_with(b"\n") {
            return Err(ended_early(job, self.child.wait().await?));
        }
        Ok(serde_json::from_slice(&reply)?)
    }
}

/// Where a process waits for its next job. Empty until the first one, and again
/// after a job it didn't answer: one that was given up on must not get another.
#[derive(Default)]
struct Slot(Option<Process>);

impl Slot {
    async fn ask(&mut self, repo: &Path, packages: &Path, job: &Job) -> Result<Reply, Failure> {
        let mut process = match self.0.take() {
            Some(process) => process,
            None => Process::start(repo, packages)?,
        };
        let reply = process.ask(job).await?;
        self.0 = Some(process);
        Ok(reply)
    }
}

fn ended_early(job: &Job, status: ExitStatus) -> Failure {
    tracing::warn!(main = %job.main, "the Typst process ended with {status}");
    Failure::Limit("the document is nested too deeply or needs too much memory to compile")
}

async fn within<T>(
    timeout: Duration,
    work: impl Future<Output = Result<T, Failure>>,
) -> Result<T, Failure> {
    let too_long = Failure::Limit("the document takes too long to compile");
    let done = tokio::time::timeout(timeout, work).await;
    done.unwrap_or(Err(too_long))
}

fn answer<T: DeserializeOwned>(reply: Reply) -> Result<T, Failure> {
    match reply {
        Reply::Done(value) => Ok(serde_json::from_value(value)?),
        Reply::Document(diagnostics) => Err(Failure::Document(diagnostics)),
        Reply::Failed(message) => Err(Failure::Other(anyhow::anyhow!(message))),
    }
}

static RUNNING: Semaphore = Semaphore::const_new(AT_ONCE);

/// Compiles to PDF, in a process that ends with it.
pub async fn pdf(request: &Request, timeout: Duration) -> Result<Vec<u8>, Failure> {
    let _running = RUNNING.acquire().await?;
    let mut process = Process::start(&request.repo, &request.packages)?;
    within(timeout, async {
        let reply = process.ask(&request.job).await?;
        answer::<()>(reply)?;
        // The PDF goes on until the process ends, which it does without more jobs.
        let Process {
            mut child,
            jobs,
            mut replies,
        } = process;
        drop(jobs);
        let mut pdf = Vec::new();
        replies.read_to_end(&mut pdf).await?;
        let status = child.wait().await?;
        if !status.success() {
            // What there is of the PDF is only part of it.
            return Err(ended_early(&request.job, status));
        }
        Ok(pdf)
    })
    .await
}

/// One check at a time, so that PDFs and jumps never wait for more than one of its documents.
static CHECKING: Semaphore = Semaphore::const_new(1);
/// How long one check may go on; what is left by then stays unchecked.
const CHECK_FOR: Duration = Duration::from_secs(20);

/// A document that a commit would leave broken.
#[derive(Serialize, ts_rs::TS)]
#[ts(export)]
pub struct BrokenDocument {
    pub path: String,
    pub error: Diagnostic,
}

#[derive(Default, Serialize, ts_rs::TS)]
#[ts(export)]
pub struct Checked {
    pub broken: Vec<BrokenDocument>,
    /// How many documents there was no time for.
    #[ts(type = "number")]
    pub unchecked: usize,
}

/// A document to check.
pub struct Document {
    pub path: String,
    /// What it was called before. `None` if it doesn't matter whether it compiled then.
    pub was: Option<String>,
}

/// Which of `documents` don't compile at `after`, though they did at `before`
/// if that matters.
pub async fn check(
    repo: PathBuf,
    packages: PathBuf,
    (before, after): (Oid, Oid),
    documents: Vec<Document>,
    timeout: Duration,
) -> Result<Checked> {
    let _checking = CHECKING.acquire().await?;
    let mut slot = Slot::default();
    let mut first_error = async |commit: Oid, main: String| -> Result<Option<Diagnostic>> {
        let job = Job {
            commit: commit.to_string(),
            main,
            utc_offset: 0,
            task: Task::Prepare,
        };
        let _running = RUNNING.acquire().await?;
        let compiled = within(timeout, async {
            let reply = slot.ask(&repo, &packages, &job).await?;
            slot.0
                .take_if(|process| process.memory() >= MEMORY_LIMIT / 2);
            answer::<()>(reply)
        });
        match compiled.await {
            Ok(()) => Ok(None),
            Err(Failure::Document(errors)) => Ok(errors.into_iter().next()),
            Err(Failure::Limit(message)) => Ok(Some(Diagnostic {
                severity: "error".to_owned(),
                path: None,
                line: None,
                message: message.to_owned(),
                hints: Vec::new(),
            })),
            Err(Failure::Other(e)) => Err(e),
        }
    };

    let mut broken = Vec::new();
    let mut unchecked = documents.len();
    let all = async {
        for Document { path, was } in documents {
            if let Some(error) = first_error(after, path.clone()).await? {
                let was_broken = match was {
                    Some(was) => first_error(before, was).await?.is_some(),
                    None => false,
                };
                if !was_broken {
                    broken.push(BrokenDocument { path, error });
                }
            }
            unchecked -= 1;
        }
        anyhow::Ok(())
    };
    // Out of time, it keeps what it found so far.
    if let Ok(done) = tokio::time::timeout(CHECK_FOR, all).await {
        done?;
    }
    Ok(Checked { broken, unchecked })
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
        let mut slot = Slot::default();
        let mut replies = BTreeMap::new();
        for path in paths {
            let job = Job {
                commit: commit.to_string(),
                main: path,
                utc_offset: 0,
                task: Task::Strings,
            };
            match slot.ask(&repo, &packages, &job).await {
                Ok(reply) => {
                    replies.insert(job.main, reply);
                }
                Err(Failure::Limit(_)) => {}
                Err(failure) => return Err(failure),
            }
        }
        Ok(replies)
    });
    let replies = replies.await?.into_iter();
    replies
        .map(|(path, reply)| Ok((path, answer(reply)?)))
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
    process: Arc<tokio::sync::Mutex<Slot>>,
}

static ALL_KEPT: Mutex<Vec<Kept>> = Mutex::new(Vec::new());

fn kept(request: &Request) -> Arc<tokio::sync::Mutex<Slot>> {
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
    // The last one used is first.
    all.insert(0, found);
    all.truncate(KEPT);
    process
}

/// Notes what a process holds after a job, and ends the ones used longest ago
/// when all of them together hold too much.
fn measured(process: &Arc<tokio::sync::Mutex<Slot>>, memory: u64) {
    let mut all = ALL_KEPT.lock().unwrap();
    if let Some(kept) = all.iter_mut().find(|k| Arc::ptr_eq(&k.process, process)) {
        kept.memory = memory;
    }
    // Newest first: once they hold too much, all the older ones go.
    let mut held = 0;
    all.retain(|kept| {
        held += kept.memory;
        held <= KEPT_MEMORY
    });
}

/// What the task found, from a process that stays for the next one.
pub async fn ask<T: DeserializeOwned>(request: &Request, timeout: Duration) -> Result<T, Failure> {
    let kept = kept(request);
    tokio::spawn(async {
        tokio::time::sleep(KEEP_FOR).await;
        ALL_KEPT
            .lock()
            .unwrap()
            .retain(|k| k.used.elapsed() < KEEP_FOR);
    });
    let mut slot = kept.lock().await;
    let _running = RUNNING.acquire().await?;
    let was_used = slot.0.is_some();
    let reply = within(timeout, async {
        let (repo, packages) = (&request.repo, &request.packages);
        match slot.ask(repo, packages, &request.job).await {
            // It may have ended because of the jobs before this one.
            Err(Failure::Limit(_)) if was_used => slot.ask(repo, packages, &request.job).await,
            answered => answered,
        }
    })
    .await?;
    measured(&kept, slot.0.as_ref().map_or(0, Process::memory));
    answer(reply)
}

/// The process's side: does the jobs that come in on stdin, one per line, for
/// the repository its arguments name, and writes the answers to stdout.
pub fn main(args: std::env::ArgsOs) -> Result<()> {
    limit(libc::RLIMIT_DATA, MEMORY_LIMIT)?;
    limit(libc::RLIMIT_CORE, 0)?;
    let mut args = args.map(PathBuf::from);
    let (Some(repo), Some(packages)) = (args.next(), args.next()) else {
        bail!("missing argument");
    };
    std::thread::Builder::new()
        .stack_size(STACK)
        .spawn(move || work(&repo, packages))?
        .join()
        .unwrap_or_else(|_| bail!("the compiler panicked"))
}

fn work(repo: &Path, packages: PathBuf) -> Result<()> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()?;
    let packages = PackageCache::new(packages);
    let mut compiled = None;
    for line in std::io::stdin().lock().lines() {
        let request: Job = serde_json::from_str(&line?)?;
        let job = export::Job {
            repo,
            commit: request.commit.parse()?,
            main: request.main,
            utc_offset: request.utc_offset,
            packages: &packages,
            runtime: runtime.handle(),
        };
        let mut pdf = Vec::new();
        let reply = match answer_to(&job, &request.task, &mut compiled, &mut pdf) {
            Ok(value) => Reply::Done(value),
            Err(ExportError::Document(diagnostics)) => Reply::Document(diagnostics),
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
    // A document made from something else goes before the new one takes up memory.
    let known = last.take().filter(|(from, _)| *from == of);
    let made = match known {
        Some(made) => made,
        None => (of, job.compile()?),
    };
    Ok(&last.insert(made).1)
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
