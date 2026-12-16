use super::{check_cancelled, workspace_root, workspace_target, Cancellation, WorkspaceRoot};
use crate::error::{Failure, Result, INVALID_READ};
use napi::bindgen_prelude::AsyncTask;
use napi::{Env, Task};
use napi_derive::napi;
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufRead, BufReader, Seek, SeekFrom};
use std::path::PathBuf;
use std::sync::atomic::AtomicBool;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::SystemTime;

const MAX_PAGE_BYTES: usize = 50 * 1024;
const READ_BUFFER_BYTES: usize = 8 * 1024;
const PDF_HEADER: &[u8] = b"%PDF-";
const MAX_CURSORS: usize = 256;

pub struct Page {
    text: String,
    next_line: Option<i64>,
    /// Bytes from the reader's start to the start of `next_line`.
    next_offset: u64,
}

/// Where the last page of a file stopped, so the next page seeks instead of rescanning the prefix.
#[derive(Clone, Copy)]
struct Cursor {
    stamp: (u64, Option<SystemTime>),
    line: i64,
    offset: u64,
}

// shortcut: a rewrite that keeps the size and modification time reuses a stale offset; add a content hash if that matters.
static CURSORS: LazyLock<Mutex<HashMap<PathBuf, Cursor>>> = LazyLock::new(Default::default);

fn read_page(
    mut reader: impl BufRead,
    first_line: i64,
    start_line: i64,
    limit: i64,
    path: &str,
    cancelled: &AtomicBool,
) -> Result<Page> {
    let invalid_text = || Failure::new(INVALID_READ, format!("Expected a UTF-8 text file: {path}"));
    let mut first_chunk = first_line == 1;
    let mut line = first_line;
    let mut consumed: u64 = 0;
    let mut line_start: u64 = 0;
    let mut bytes = Vec::new();
    let mut complete_bytes = 0;
    let next_line = 'page: loop {
        check_cancelled(cancelled)?;
        let chunk = reader.fill_buf()?;
        if chunk.is_empty() {
            break None;
        }
        if first_chunk && chunk.starts_with(PDF_HEADER) {
            return Err(invalid_text());
        }
        first_chunk = false;
        let mut offset = 0;
        while offset < chunk.len() {
            let newline = chunk[offset..].iter().position(|&byte| byte == b'\n');
            let end = newline.map_or(chunk.len(), |index| offset + index + 1);
            if line >= start_line {
                if line - start_line >= limit {
                    break 'page Some((line, line_start));
                }
                if bytes.len() + end - offset > MAX_PAGE_BYTES {
                    if complete_bytes == 0 {
                        return Err(Failure::new(
                            INVALID_READ,
                            format!("Line {line} exceeds {MAX_PAGE_BYTES} bytes: {path}"),
                        ));
                    }
                    bytes.truncate(complete_bytes);
                    break 'page Some((line, line_start));
                }
                bytes.extend_from_slice(&chunk[offset..end]);
            }
            if newline.is_some() {
                line += 1;
                line_start = consumed + end as u64;
                complete_bytes = bytes.len();
            }
            offset = end;
        }
        let length = chunk.len();
        reader.consume(length);
        consumed += length as u64;
    };
    check_cancelled(cancelled)?;
    let text = String::from_utf8(bytes).map_err(|_| invalid_text())?;
    if text.contains('\0') {
        return Err(invalid_text());
    }
    Ok(Page {
        text,
        next_line: next_line.map(|(line, _)| line),
        next_offset: next_line.map_or(0, |(_, offset)| offset),
    })
}

#[napi(object)]
pub struct ReadResult {
    pub text: Option<String>,
    pub next_line: Option<i64>,
    pub error: Option<Failure>,
}

pub struct ReadTask {
    root: WorkspaceRoot,
    path: String,
    start_line: i64,
    limit: i64,
    cancelled: Arc<AtomicBool>,
}

impl ReadTask {
    fn run(&self) -> Result<Page> {
        check_cancelled(&self.cancelled)?;
        if self.start_line < 1 || self.limit < 1 {
            return Err(Failure::new(
                INVALID_READ,
                "startLine and limit must be positive",
            ));
        }
        let root = workspace_root(&self.root)?;
        let target = workspace_target(&root, &self.path)?;
        target.regular_file()?;
        let mut file = File::open(&target.location)?;
        let metadata = file.metadata()?;
        let stamp = (metadata.len(), metadata.modified().ok());
        let cursors = || CURSORS.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        let resume = cursors()
            .get(&target.location)
            .filter(|cursor| cursor.stamp == stamp && cursor.line <= self.start_line)
            .copied()
            .unwrap_or(Cursor { stamp, line: 1, offset: 0 });
        file.seek(SeekFrom::Start(resume.offset))?;
        let page = read_page(
            BufReader::with_capacity(READ_BUFFER_BYTES, file),
            resume.line,
            self.start_line,
            self.limit,
            &target.path,
            &self.cancelled,
        )?;
        if let Some(line) = page.next_line {
            let mut cursors = cursors();
            if cursors.len() >= MAX_CURSORS {
                cursors.clear();
            }
            cursors.insert(target.location.clone(), Cursor { stamp, line, offset: resume.offset + page.next_offset });
        }
        Ok(page)
    }
}

impl Task for ReadTask {
    type Output = Result<Page>;
    type JsValue = ReadResult;

    fn compute(&mut self) -> napi::Result<Self::Output> {
        Ok(self.run())
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> napi::Result<Self::JsValue> {
        Ok(match output {
            Ok(page) => ReadResult {
                text: Some(page.text),
                next_line: page.next_line,
                error: None,
            },
            Err(error) => ReadResult {
                text: None,
                next_line: None,
                error: Some(error),
            },
        })
    }
}

#[napi]
pub fn read_file(
    root: WorkspaceRoot,
    path: String,
    start_line: i64,
    limit: i64,
    token: &Cancellation,
) -> AsyncTask<ReadTask> {
    AsyncTask::new(ReadTask {
        root,
        path,
        start_line,
        limit,
        cancelled: token.flag.clone(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn preserves_utf8_and_crlf_across_chunks() -> Result<()> {
        let reader = BufReader::with_capacity(2, "\u{1f642}\r\nnext".as_bytes());
        let page = read_page(reader, 1, 1, 1, "example.txt", &AtomicBool::default())?;
        assert_eq!(page.text, "\u{1f642}\r\n");
        assert_eq!(page.next_line, Some(2));
        Ok(())
    }

    #[test]
    fn continues_from_the_offset_of_the_next_line() -> Result<()> {
        let text = "one\ntwo\r\nthree\nfour";
        let first = read_page(BufReader::with_capacity(3, text.as_bytes()), 1, 1, 2, "log.txt", &AtomicBool::default())?;
        // The second line crosses the page limit partway through a buffered chunk.
        let full = format!("{}\n{}\n", "a".repeat(MAX_PAGE_BYTES - 10), "b".repeat(20));
        let wide = read_page(BufReader::with_capacity(7, full.as_bytes()), 1, 1, 9, "log.txt", &AtomicBool::default())?;
        assert_eq!((wide.next_line, wide.next_offset), (Some(2), (MAX_PAGE_BYTES - 9) as u64));
        assert_eq!((first.text.as_str(), first.next_line), ("one\ntwo\r\n", Some(3)));
        let rest = &text.as_bytes()[first.next_offset as usize..];
        let next = read_page(BufReader::with_capacity(3, rest), 3, 4, 1, "log.txt", &AtomicBool::default())?;
        assert_eq!((next.text.as_str(), next.next_line), ("four", None));
        Ok(())
    }
}
