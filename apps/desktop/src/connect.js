const form = document.querySelector('form')
const address = document.querySelector('input')
const button = document.querySelector('button')
const problem = document.querySelector('#problem')

const { server } = await nyxDesktop.settings()
const reason = new URLSearchParams(location.search).get('problem')
address.value = server.replace(/^https:\/\//, '')
problem.textContent = reason ?? ''

form.addEventListener('submit', async (event) => {
  event.preventDefault()
  button.disabled = true
  problem.textContent = ''
  // On success the app opens Nyx, and this page is gone.
  problem.textContent = await nyxDesktop.connect(address.value)
  button.disabled = false
})
