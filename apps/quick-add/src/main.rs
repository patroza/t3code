#![cfg_attr(windows, windows_subsystem = "windows")]
use quick_add::{
    core::{leads::Leads, service, vault::SystemKeyring},
    platform::{self, Command},
};
use std::process::ExitCode;

const HELP: &str = "\
T3 Quick Add: write to a lead thread from anywhere.

  t3-quick-add                 run in the background
  t3-quick-add toggle          show or hide the box (use this for your shortcut)
  t3-quick-add show|hide|quit
      --lead <id or name>      with toggle or show: write to this lead
  t3-quick-add leads           list the leads: id, name, server
  t3-quick-add pair            connect to a T3 Code server; asks for its pairing link
  t3-quick-add servers         list the connected servers
  t3-quick-add forget <name>   disconnect from a server
";

/// The value of `--lead`, as `--lead x` or `--lead=x`.
fn lead(args: &[String]) -> Option<String> {
    let at = args.iter().position(|arg| arg.starts_with("--lead"))?;
    let value = match args[at].split_once('=') {
        Some((_, value)) => value,
        None => args.get(at + 1)?,
    };
    // A line of its own in what goes to the running app.
    Some(value.replace('\n', " ")).filter(|value| !value.trim().is_empty())
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let word = args.first().map_or("", String::as_str);
    // First, because every millisecond here is one the user waits for the box.
    if let Some(command) = Command::new(word, lead(&args)) {
        return finish(platform::command(command));
    }
    if word.is_empty() {
        return finish(platform::run(None));
    }
    if word == "run" {
        let show = args.iter().any(|arg| arg == "--show");
        return finish(platform::run(
            show.then(|| Command::Show { lead: lead(&args) }),
        ));
    }
    platform::attach_terminal();
    match word {
        "leads" => {
            let leads = Leads::load();
            for lead in leads.sorted() {
                let server = leads.server_name(&lead.server).unwrap_or("");
                println!("{}\t{}\t{server}", lead.thread, lead.title);
            }
            ExitCode::SUCCESS
        }
        // Read from the input, so the link stays out of the shell's history and the process list.
        "pair" => {
            eprintln!("Paste a pairing link from T3 Code and press Enter:");
            let mut link = String::new();
            let read = std::io::stdin().read_line(&mut link);
            finish(read.map_err(|error| error.to_string()).and_then(|_| {
                let name = service::pair(&SystemKeyring, &link)?;
                println!("Connected to {name}.");
                Ok(())
            }))
        }
        "servers" => {
            for server in Leads::load().servers {
                println!("{}", server.name);
            }
            ExitCode::SUCCESS
        }
        "forget" => finish(service::forget(
            &SystemKeyring,
            args.get(1).map_or("", String::as_str),
        )),
        _ => {
            print!("{HELP}");
            ExitCode::from(u8::from(!matches!(word, "help" | "--help" | "-h")))
        }
    }
}

fn finish(result: Result<(), String>) -> ExitCode {
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("t3-quick-add: {error}");
            ExitCode::FAILURE
        }
    }
}
