// Runs before the first paint, so that the page never flashes in the wrong colors or sizes.
{
  const theme = localStorage.getItem('nyx.theme')
  if (theme === 'dark' || theme === 'light') document.documentElement.dataset.theme = theme
  const size = localStorage.getItem('nyx.size')
  if (size === 'small' || size === 'large' || size === 'huge') document.documentElement.dataset.size = size
}
