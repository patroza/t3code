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
  t3-quick-add pair            connect to a T3 Code server; asks for its pairing link
  t3-quick-add servers         list the connected servers
  t3-quick-add forget <name>   disconnect from a server
";

fn main() -> ExitCode {
    let mut args = std::env::args().skip(1);
    let word = args.next().unwrap_or_default();
    // First, because every millisecond here is one the user waits for the box.
    if let Some(command) = Command::parse(&word) {
        return finish(platform::command(command));
    }
    match word.as_str() {
        "" => finish(platform::run(false)),
        "run" => finish(platform::run(args.next().as_deref() == Some("--show"))),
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
            &args.next().unwrap_or_default(),
        )),
        _ => {
            print!("{HELP}");
            ExitCode::from(u8::from(!matches!(
                word.as_str(),
                "help" | "--help" | "-h"
            )))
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
