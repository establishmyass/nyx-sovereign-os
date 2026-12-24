// Runs before the first paint, so that the page never flashes in the wrong colors.
{
  const theme = localStorage.getItem('nyx.theme')
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme
}
