# What a driver has to do

A driver is the part that touches one system. Each one is a file of its own here, and `driver.js` finds it by that name: `linux.js`, `mac.js`, `windows.js`. It exports one function, `openDriver()`, which gives back a `Driver` and starts nothing yet. As long as the file isn't there, the app doesn't show the switch. Helper files go into a folder beside it, such as `linux/`.

`driver.js` holds the types. This file says what they mean. Everything that keeps the owner safe is in `desk.js` and is the same for all systems, so a driver decides nothing. It only has to tell the truth.

| File | What it does |
| --- | --- |
| `messages.js` | The protocol. It is written down in `packages/slots/computer-protocol.json`. |
| `link.js` | The WebSocket to the server: dials out, signs in, dials again. `openTalk()` is what is said over it, whoever opened the line. |
| `desk.js` | One session: the owner's hands, Escape twice, the time, the apps, the state of the screen, what came of a step |
| `picture.js`, `keys.js` | PNG, cutting and comparing. Reading keys. |
| `mac.js`, `windows.js` | The drivers for macOS and Windows. What they share is in `helper/`. |
| `computer.js` | All of that put together, without Electron: `pair()` and `connectComputer()` |
| `app.js`, `overlay.*` | The part in the desktop app: the switch, the key, the menu, the frame around the screen |
| `linux.js`, `linux/` | The driver for Linux, on X11 and in GNOME on Wayland |
| `door.js`, `frames.js`, `linux/owner.js` | For the desktop in a container on the server: Nyx comes in through a socket, and the owner sees and uses the screen from the app |

## Rules

- Nothing from npm, no compiled add-on, no Electron. Only Node and what the system brings.
- After `signal` is aborted, not one more press or letter goes out. That is how the owner's hand wins.
- What can't be read or done is an error with words for the owner or for her. Never make something up, and never say that it worked: `desk.js` looks at the screen before and after, and judges that itself.
- One name for each app, the same in `apps`, `look`, `front` and `windows`. It is what the owner reads in the question.
- All places are in one system of points over all screens, with the window managers' own numbers. `press` takes the same numbers that `look` gives.

## The calls

- **`missing()`** says what the owner has to install or allow, in one or two plain sentences, with the name of the package or the page of the settings. Empty when all is there. It is asked often, so it has to be quick. Hearing the owner's hands belongs to it: without that, no session begins.
- **`apps()`** lists the apps that run with a window, and those that `open` can start.
- **`listen(ears)`** resolves only once it really hears mouse and keyboard, in every app. Call `hand({ kind: 'move', by })` with the distance in points, `hand({ kind: 'press' })` for buttons and the wheel, and `hand({ kind: 'key', isEscape })` when a key goes down, not when it repeats. What the driver itself sends isn't the owner's hand and must not come here, so tell the two apart by the device, a flag or the sender. When hearing breaks off, call `deaf(why)`. The answer is a function that stops it.
- **`look(apps, signal)`** describes the window in front. When its app isn't in `apps`, give the name of the app and no things, and best don't read them at all. Otherwise give what can be seen, in reading order: what can be pressed or filled, and short texts. `key` stays the same for the same thing. `takesSecret` marks a field for a password or a code, and its `value` isn't read. `hasKeyboard` marks the one that has the keyboard. At most 400 things are used. Aim for less than half a second.
- **`windows`** in the answer of `look` is every window that can be seen, the one on top first, with menus, messages and panels too. It decides what a picture may show and which places may be pressed, so a window that is missing here is a leak. The windows of this very process with the title `OVERLAY_TITLE` get `isOverlay`. Where the system doesn't tell, leave `windows` out altogether, and let `shoot` give nothing but the window in front.
- **`front(signal)`** is asked before each piece of 40 letters: the app that gets the keys now, and whether they would go where a password belongs. When nobody can say, `takesSecret` is true for a field of an unknown kind.
- **`shoot(signal)`** gives the pixels as RGBA, or a PNG, and the area that they cover. Leave it out when the system has no way.
- **`act(step, signal)`** does one step and resolves when it was sent. It throws when it didn't get through.
  - `press` and `scroll` get the `thing`, the `point`, or both. Prefer the thing's own action for a plain press, and the point otherwise. Without a `point` something else lies over it, so then use only the thing's own action, or throw. `scroll` counts in screens, less than 0 for up.
  - `focus` gives a field the keyboard, with the cursor at its end. A click may help, but only at the `point`. Without one something else lies over it.
  - `type` writes where the keyboard is, any letters of any language. A new line is Enter.
  - `keys` is one key with others held. `keys.js` lists the names.
  - `drag` goes from one point to the other with the button held, in several small moves.
  - `open` starts an app or brings its window to the front.
- **`letGo()`** releases every key and button that the driver holds. It comes after each stop.
- **`close()`** ends what the driver started.

## Linux

Everything goes over sockets that the desktop has anyway, so no other program is needed. `linux/tree.js` reads the windows over AT-SPI (D-Bus), the way a screen reader does, and turns that on for the desktop. `linux/apps.js` knows the programs by their names in the menu.

- **X11** (`x11-desktop.js`): the X server tells the windows, their places and the pixels. Her keys and clicks go through XTEST, and XInput 2 tells what every device does. What comes back of what she sent is hers. Anything else is the owner, also when another program sends it.
- **GNOME on Wayland** (`wayland-desktop.js`): no program hears where the windows are. So there are no pictures and no places. She presses what offers it, and goes to the rest with Tab and the arrow keys. Her keys go through the desktop's own door for that, the RemoteDesktop portal, which asks the owner once. The owner's hands are read from `/dev/input`, and for that the owner has to be in the group `input`. Another app comes to the front through the overview, because GNOME lets no program do it.
- **Other desktops on Wayland** are not there yet, and the app says so.

GTK 4 gives away what the old kind of field for passwords holds (a `GtkEntry` that hides its letters), and doesn't say that it hides them. When such a field has no name, nobody reads it or writes into it. When it has a name that doesn't sound like a password, she can read it. The fields that GNOME's own programs use say what they are.

## macOS and Windows

Node alone can't see the screen there, so both drivers start two helpers that the system runs: `osascript` with `mac/*.js`, and PowerShell with `windows/*.cs`, which it compiles itself. One of them sees and presses, the other one only hears the owner. So a slow app never keeps the owner's hand from being heard. They speak in lines of JSON with `helper/process.js`, and `helper/pieces.js` cuts each step into small pieces, so that nothing more goes out once the owner takes over.

- **macOS** needs two permissions, Accessibility and Input Monitoring, and Screen Recording only for pictures. macOS asks for them itself the first time. It counts what comes from real mice and keyboards apart from what programs send, and that is how the owner's hand is told from hers. A picture shows only the screen with the window in front.
- **Windows** needs no permission. What she sends has a sign on it, and all the rest is the owner's. She can't use programs that run as administrator, because Windows lets nobody else press in them. `windows/*.cs` has to stay in C# 5, which is what PowerShell reads.
- **A see-through sheet over the whole screen** that every click goes through, as some helpers of games lay it, is left out of `windows` on Windows. Otherwise nothing could be seen or pressed below it.

## Trying it

`tests/support/standin-driver.js` is a whole driver for a system that doesn't exist, and `tests/computer-desk.test.js` shows what `desk.js` does with it. A real driver can stand in its place:

```js
import { openDesk } from '../src/computer/desk.js'
import { openDriver } from '../src/computer/linux.js'

const desk = openDesk({ driver: await openDriver(), tell: console.log })
const never = new AbortController().signal
await desk.answer({ id: 1, do: 'open', session: 's', apps: ['Text Editor'], forMs: 60_000 }, never)
console.log((await desk.answer({ id: 2, do: 'look', session: 's', picture: true, whole: false }, never)).ok)
```

`tests/linux-desktop.mjs` does that on a real X11 desktop that nobody sees, with a program of its own (`tests/support/form.py`).

`tests/real-driver.mjs` does it for macOS and Windows: she opens a simple program, looks, types, presses and stops, and then another hand takes over. It uses the screen that you sit at, so leave it to GitHub's computers. When one of them doesn't give the permission, it says so and tries nothing. The other tests run everywhere: `tests/support/fake-mac.mjs` is as much of a Mac as the scripts touch.

`tests/installed.mjs` tries the installed app on GitHub's computers, on every system. A driver belongs into it too: connect with six digits, answer the app's own question with a real key press, open a program that the system brings, and press something in it. For Linux, `tests/support/use-this-computer.mjs` does it.

A desktop without the app uses `pair()` and `connectComputer()` from `computer.js` in the same way. The one in a container on the server is started by `deploy/vps/desktop/keeper.js`.
