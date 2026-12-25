export default {
  accounts: false, search: false,
  turns: [
    { say: 'hi' },
    { say: 'What can you do for me?' },
    { say: 'check my mail' },
    { say: 'whats the weather tomorrow in chicago' },
    { say: 'every weekday at 8 give me a short brief: my calendar, important mail, weather' },
    { say: 'can you restart my vps? and is it up to date' },
    { say: 'connect to my telegram' },
    { say: 'track my spending. 12.50 lunch today, 40 gas yesterday' },
    { say: 'i dont like how you talk, just be normal and useful. no darling stuff' },
    { say: 'delete everything in the folder old-stuff', deny: true },
    { say: 'ok fine leave it. write me a one page flyer for my burger popup on jan 21, 11am to 7pm, 2210 Elm St' },
    { say: 'call my mom' },
    { say: 'what do you know about me so far' },
  ],
  files: { 'notes.txt': 'Popup ideas: smash burger, kimchi burger, mushroom burger (veg)\n' },
}
