# T3 Quick Add

A small app of its own that sends a thought or a screenshot to a [lead thread](../../docs/user/lead-threads.md) from anywhere. A shortcut shows a box over whatever is on screen. Type, paste, press Enter, and you are back where you were.

The newest build is always at the same place, the prerelease [quick-add-latest](https://github.com/patroza/t3code/releases/tag/quick-add-latest), with checksums. It is not a T3 Code release.

## Linux (Wayland)

Needs a compositor with wlr-layer-shell, such as Hyprland or Sway, and a running keyring (Secret Service).

1. Download `t3-quick-add-linux`, make it executable and put it on your `PATH` as `t3-quick-add`:

   ```sh
   gh release download quick-add-latest --repo patroza/t3code --pattern t3-quick-add-linux --output /tmp/t3-quick-add --clobber && install -Dm755 /tmp/t3-quick-add ~/.local/bin/t3-quick-add
   ```

2. Start it once with `t3-quick-add &`, then run `t3-quick-add toggle`. In T3 Code, create a pairing link, paste it into the box and press Enter.
3. Let your compositor start it and give it a shortcut that is still free. For Hyprland with Lua configuration (`hyprland.lua`):

   ```lua
   hl.on("hyprland.start", function() hl.exec_cmd("t3-quick-add") end)
   hl.bind("SUPER + ALT + N", hl.dsp.exec_cmd("t3-quick-add toggle"), { description = "T3 Quick Add" })
   -- Optional: no fade, so the box is there at once
   hl.layer_rule({ match = { namespace = "t3-quick-add" }, no_anim = true })
   ```

The box needs no window rule: it is a layer, centred, on top and focused.

## Windows 11

Download `t3-quick-add-windows.exe` from the same place, start it and press **Ctrl+Alt+K**. Paste a pairing link from T3 Code and press Enter. The icon in the notification area opens the box, turns on **Start with Windows** and quits the app.

Other shortcuts go into `%LOCALAPPDATA%\t3-quick-add\settings.json`. Start the app again after a change:

```json
{
  "shortcut": "ctrl+alt+KeyK",
  "leads": { "ctrl+alt+Digit1": "Weekly planning" }
}
```

## One lead, one key

`t3-quick-add toggle --lead "Weekly planning"` opens the box for that lead, and closes it when pressed again. `show --lead` only opens. Both work from any launcher, key menu or, on Windows, a desktop shortcut to the `.exe`.

- `t3-quick-add leads` lists every lead's id and name. Both work. The id always stays right. A name is remembered from its first use, so it keeps working when the lead is renamed later.
- If no lead or several leads have that name, the box opens without one and says so. Nothing is sent until you pick a lead.
- If its server is away, the box says so. What you send waits on this computer.

## Keys

| Key                    | Does                                                                   |
| ---------------------- | ---------------------------------------------------------------------- |
| Enter                  | Sends and closes                                                       |
| Shift+Enter            | New line                                                               |
| Tab                    | Lists the leads. Enter picks the next one, 1–9 picks directly, or type |
| Ctrl+V                 | Pastes text, a screenshot or copied picture files                      |
| Backspace at the start | Removes the last picture                                               |
| Esc                    | Closes. What you wrote stays                                           |

The mouse works too: click a lead's name to pick another, the cross on a picture to remove it, and anywhere outside to close.

A system notification tells you when a message was refused, a server no longer knows this device, or a message has waited for 10 minutes. No text is lost: a refused message comes back into the box.

The lead you wrote to last is picked. Leads of all connected servers are in one list. To disconnect, revoke **T3 Quick Add** in T3 Code's list of devices and run `t3-quick-add forget <name>`.

## What it keeps

- Server address, sign-in and device key: in the system's keyring only.
- The names of your leads, and messages that wait for a server, pictures included: in `~/.local/state/t3-quick-add` or `%LOCALAPPDATA%\t3-quick-add`, readable by you only. A message leaves the disk when its server has it.

## Working on it

`src/core` talks to T3 Code, `src/ui` draws the box into plain pixels, `src/app.rs` is what the box does, and `src/platform` shows it on one system. A new system needs a new file there and nothing else.

```sh
cargo test
cargo run --release
python3 scripts/measure.py target/release/t3-quick-add   # times and memory, Linux
```

`T3_QUICK_ADD_HOME=<folder>` runs a second copy with files of its own. The keyring is still the system's.
