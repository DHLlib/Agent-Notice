if (!('serial' in navigator)) {
  const notice = document.getElementById('unsupported')
  if (notice) notice.hidden = false
}
