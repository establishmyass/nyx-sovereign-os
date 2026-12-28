const form = document.querySelector('form')
const address = document.querySelector('input')
const button = document.querySelector('button')
const problem = document.querySelector('#problem')

const { server } = await nyxDesktop.settings()
const reason = new URLSearchParams(location.search).get('problem')
address.value = server.replace(/^https:\/\//, '')
problem.textContent = reason ?? ''

// A first sign-in link belongs only in the matching server's protected form. Never pass it through IPC.
address.addEventListener('paste', event => {
  const pasted = event.clipboardData?.getData('text/plain') ?? ''
  const fragment = pasted.indexOf('#claim=')
  if (fragment < 0) return
  event.preventDefault()
  address.value = pasted.slice(0, fragment)
  problem.textContent = 'Only the public address was kept. Check the domain before using your private link on the next screen.'
})

form.addEventListener('submit', async (event) => {
  event.preventDefault()
  if (button.disabled) return
  button.disabled = true
  problem.textContent = ''
  try {
    // On success the app opens Nyx, and this page is gone.
    problem.textContent = await nyxDesktop.connect(address.value)
  } catch (error) {
    problem.textContent = error instanceof Error ? error.message : 'Could not connect to that server.'
  } finally {
    button.disabled = false
  }
})
button.disabled = false
