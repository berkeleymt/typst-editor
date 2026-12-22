//! Runs each compile in a process of its own. A document can nest deeply
//! enough to overflow the stack, ask for more memory than there is, or loop
//! forever, and Typst can't be stopped from inside; a process can be, and
//! takes nothing else down with it.

use std::{io::Write, path::PathBuf, process::Stdio, time::Duration};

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
const AT_ONCE: usize = 2;
/// What fetching packages may need from the environment. The rest, which
/// holds the server's secrets, stays out of the process.
const ENVIRONMENT: [&str; 8] = [
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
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

#[derive(Serialize, Deserialize)]
pub struct Request {
    pub repo: PathBuf,
    pub commit: String,
    pub main: String,
    pub packages: PathBuf,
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
        .arg(serde_json::to_string(request)?)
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
        tracing::warn!(main = %request.main, "the Typst process ended with {}", output.status);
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

/// The process's side: does what `request` asks and writes the answer to stdout.
pub fn main(request: &str) -> Result<()> {
    limit(libc::RLIMIT_DATA, MEMORY_LIMIT)?;
    limit(libc::RLIMIT_CORE, 0)?;
    let request: Request = serde_json::from_str(request)?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()?;
    let packages = PackageCache::new(request.packages);
    let job = export::Job {
        repo: &request.repo,
        commit: request.commit.parse()?,
        main: &request.main,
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

fn limit(resource: libc::__rlimit_resource_t, value: u64) -> Result<()> {
    let limit = libc::rlimit {
        rlim_cur: value,
        rlim_max: value,
    };
    // SAFETY: `limit` is a valid rlimit for the length of the call.
    if unsafe { libc::setrlimit(resource, &limit) } != 0 {
        bail!("setting a limit: {}", std::io::Error::last_os_error());
    }
    Ok(())
}
