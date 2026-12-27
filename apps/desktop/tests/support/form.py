"""A small program for tests/linux-desktop.mjs, and a second one with another name that she may not use."""

import sys

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("Gdk", "3.0")
from gi.repository import Gdk, GLib, Gtk  # noqa: E402

name = sys.argv[1]
GLib.set_prgname(name)
Gdk.set_program_class(name)
window = Gtk.Window(title=name + " window")
window.set_default_size(420, 360)
box = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=6, margin=10)
window.add(box)
said = Gtk.Label(label="Nothing yet")


def row(label, field):
    line = Gtk.Box(spacing=6)
    words = Gtk.Label(label=label, use_underline=True)
    words.set_mnemonic_widget(field)
    line.pack_start(words, False, False, 0)
    line.pack_start(field, True, True, 0)
    box.add(line)


title = Gtk.Entry()
row("_Title", title)
row("_Secret", Gtk.Entry(visibility=False))
save = Gtk.Button(label="Save")
save.connect("clicked", lambda _: said.set_label("Saved " + title.get_text()))
box.add(save)
menus = Gtk.MenuBar()
file = Gtk.MenuItem(label="File")
menu = Gtk.Menu()
item = Gtk.MenuItem(label="Print")
item.connect("activate", lambda _: said.set_label("Printed"))
menu.append(item)
file.set_submenu(menu)
menus.append(file)
box.add(menus)
box.add(said)

# Nothing here says what it is. She can only see it in a picture.
paper = Gtk.EventBox(height_request=120)
paper.override_background_color(Gtk.StateFlags.NORMAL, Gdk.RGBA(0, 0.4, 1, 1))
paper.add_events(Gdk.EventMask.BUTTON_PRESS_MASK | Gdk.EventMask.BUTTON_RELEASE_MASK | Gdk.EventMask.POINTER_MOTION_MASK | Gdk.EventMask.SCROLL_MASK)
start = {}


def press(_, event):
    start["x"] = event.x


paper.connect("button-press-event", press)
paper.connect("button-release-event", lambda _, event: said.set_label("Dragged %d" % (event.x - start["x"])))
paper.connect("scroll-event", lambda _, event: said.set_label("Scrolled " + event.direction.value_nick))
box.add(paper)

window.connect("destroy", Gtk.main_quit)
window.show_all()
Gtk.main()
