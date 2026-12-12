// "#scan=2&rot=1.3" shows only page 2, rotated 1.3 degrees, styled as a paper scan (see doc.css).
// Add "&noise=0" to leave out the paper grain.
const q = new URLSearchParams(location.hash.slice(1));
if (q.has('scan')) {
  const n = Number(q.get('scan'));
  document.querySelectorAll('.page').forEach((p, i) => { if (i + 1 !== n) p.remove(); });
  document.documentElement.classList.add('scan');
  if (q.get('noise') === '0') document.documentElement.classList.add('clean'); // noise bloats PNGs
  document.documentElement.style.setProperty('--rot', `${Number(q.get('rot') || 0)}deg`);
}
