//! Runs each compile in a process of its own. A document can nest deeply
//! enough to overflow the stack, ask for more memory than there is, or loop
//! forever, and Typst can't be stopped from inside; a process can be, and
//! takes nothing else down with it.

use std::{ffi::OsString, io::Write, path::PathBuf, process::Stdio, time::Duration};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use serde_json::Value;
use tokio::sync::Semaphore;

use super::{
    PackageCache,
    export::{self, ExportError, PagePlace, SourcePlace},
};

/// The server's first argument when it is started to compile one document.
pub const COMMAND: &str = "typst-job";

const MEMORY_LIMIT: u64 = 1 << 30;
/// Set here so that how deeply a document may nest doesn't depend on the machine.
const STACK: usize = 64 << 20;
const AT_ONCE: usize = 2;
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
    SourceAt(PagePlace),
    PageOf(SourcePlace),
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

/// What the task found, and the PDF if it was to make one.
pub async fn run<T: DeserializeOwned>(
    request: &Request,
    timeout: Duration,
) -> Result<(T, Vec<u8>), Failure> {
    static RUNNING: Semaphore = Semaphore::const_new(AT_ONCE);
    let _running = RUNNING.acquire().await?;

    let child = tokio::process::Command::new(std::env::current_exe()?)
        .arg(COMMAND)
        .arg(&request.repo)
        .arg(&request.packages)
        .arg(serde_json::to_string(&request.job)?)
        .env_clear()
        .envs(
            ENVIRONMENT
                .iter()
                .filter_map(|k| Some((k, std::env::var_os(k)?))),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .context("starting the Typst process")?;
    let Ok(output) = tokio::time::timeout(timeout, child.wait_with_output()).await else {
        return Err(Failure::Limit("the document takes too long to compile"));
    };
    let mut output = output?;
    if !output.status.success() {
        tracing::warn!(main = %request.job.main, "the Typst process ended with {}", output.status);
        return Err(Failure::Limit(
            "the document is nested too deeply or needs too much memory to compile",
        ));
    }

    let end = output.stdout.iter().position(|b| *b == b'\n');
    let end = end.context("the Typst process gave no answer")?;
    let rest = output.stdout.split_off(end + 1);
    match serde_json::from_slice(&output.stdout)? {
        Reply::Done(value) => Ok((serde_json::from_value(value)?, rest)),
        Reply::Document(diagnostics) => Err(Failure::Document(diagnostics)),
        Reply::Failed(message) => Err(Failure::Other(anyhow::anyhow!(message))),
    }
}

/// The process's side: does what the arguments after `COMMAND` ask and writes
/// the answer to stdout.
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
    let request: Job = serde_json::from_slice(next()?.as_encoded_bytes())?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()?;
    let packages = PackageCache::new(packages);
    let job = export::Job {
        repo: &repo,
        commit: request.commit.parse()?,
        main: &request.main,
        utc_offset: request.utc_offset,
        packages: &packages,
        runtime: runtime.handle(),
    };
    let mut pdf = Vec::new();
    let done = match &request.task {
        Task::Pdf => export::pdf(&job).map(|bytes| {
            pdf = bytes;
            Value::Null
        }),
        Task::SourceAt(place) => {
            export::source_at(&job, place).map(|found| serde_json::json!(found))
        }
        Task::PageOf(place) => export::page_of(&job, place).map(|found| serde_json::json!(found)),
    };
    let reply = match done {
        Ok(value) => Reply::Done(value),
        Err(ExportError::Document(diagnostics)) => Reply::Document(serde_json::json!(diagnostics)),
        Err(ExportError::Other(e)) => Reply::Failed(format!("{e:#}")),
    };
    let mut out = std::io::stdout().lock();
    serde_json::to_writer(&mut out, &reply)?;
    out.write_all(b"\n")?;
    out.write_all(&pdf)?;
    out.flush()?;
    Ok(())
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
