// Folio's phone capture page: photograph pages, then send them as one document. Each photo is
// redrawn as a JPEG (upright per EXIF, HEIC converted, long edge at most 3200 px) and the pages
// go up one by one, tagged with this document's id, so sending again cannot add it twice.
'use strict';

const MAX_EDGE = 3200;
const GONE = 'Folio stopped listening. Open Capture from phone again on the computer.';

const $ = (id) => document.getElementById(id);
const camera = $('camera');
const start = $('start');
const review = $('review');
const list = $('pages');
const progress = $('progress');
const status = $('status');
const buttons = [$('retake'), $('add'), $('send')];

let pages = []; // { blob, url }
let replaceLast = false;
let busy = false;
let docId = newId();

function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
}

function say(text, error) {
  status.textContent = text;
  status.classList.toggle('error', !!error);
}

function show() {
  const reviewing = pages.length > 0;
  start.hidden = reviewing;
  review.hidden = !reviewing;
  camera.tabIndex = reviewing ? -1 : 0;
  list.replaceChildren(
    ...pages.map((p, i) => {
      const img = document.createElement('img');
      img.src = p.url;
      img.alt = `Page ${i + 1}`;
      const li = document.createElement('li');
      li.append(img);
      return li;
    }),
  );
  for (const b of buttons) b.disabled = busy;
}

/** The photo as a JPEG no larger than MAX_EDGE on its long side. */
function prepare(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, MAX_EDGE / Math.max(img.naturalWidth, img.naturalHeight));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.naturalWidth * scale);
      canvas.height = Math.round(img.naturalHeight * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx || !canvas.width || !canvas.height) return reject(new Error('no canvas'));
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('no JPEG'))), 'image/jpeg', 0.9);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('unreadable'));
    };
    img.src = url;
  });
}

camera.addEventListener('change', async () => {
  const file = camera.files && camera.files[0];
  camera.value = '';
  if (!file) return;
  say('Preparing the photo…');
  let blob;
  try {
    blob = await prepare(file);
  } catch {
    if (file.type !== 'image/jpeg' && file.type !== 'image/png') {
      say('This photo could not be read. Take it again.', true);
      return;
    }
    blob = file;
  }
  const page = { blob, url: URL.createObjectURL(blob) };
  if (replaceLast && pages.length) {
    URL.revokeObjectURL(pages[pages.length - 1].url);
    pages[pages.length - 1] = page;
  } else {
    pages.push(page);
  }
  replaceLast = false;
  say(pages.length === 1 ? '1 page ready to send.' : `${pages.length} pages ready to send.`);
  show();
});

$('retake').addEventListener('click', () => {
  replaceLast = true;
  camera.click();
});

$('add').addEventListener('click', () => {
  replaceLast = false;
  camera.click();
});

function upload(blob, page, count, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `upload?doc=${encodeURIComponent(docId)}&page=${page}&pages=${count}`);
    xhr.setRequestHeader('Content-Type', blob.type);
    xhr.timeout = 180000;
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      if (xhr.status === 200) return resolve();
      const why = xhr.responseText.trim();
      if (xhr.status === 404 || xhr.status === 503 || !why) return reject(new Error(GONE));
      reject(new Error(`Folio could not take it: ${why}.`));
    };
    xhr.onerror = xhr.ontimeout = () => reject(new Error(GONE));
    xhr.send(blob);
  });
}

$('send').addEventListener('click', async () => {
  busy = true;
  show();
  const total = pages.reduce((n, p) => n + p.blob.size, 0) || 1;
  let done = 0;
  progress.value = 0;
  progress.hidden = false;
  try {
    for (let i = 0; i < pages.length; i++) {
      say(pages.length === 1 ? 'Sending…' : `Sending page ${i + 1} of ${pages.length}…`);
      await upload(pages[i].blob, i, pages.length, (sent) => (progress.value = (done + sent) / total));
      done += pages[i].blob.size;
    }
    for (const p of pages) URL.revokeObjectURL(p.url);
    pages = [];
    docId = newId();
    say('Sent. It is in your Folio Inbox.');
  } catch (e) {
    // The same document id again: pages already in are replaced, never added twice.
    say(e.message, true);
  } finally {
    busy = false;
    progress.hidden = true;
    show();
  }
});

show();
