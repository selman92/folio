import { afterEach, expect, it } from 'vitest';
import { installFocusRescue } from './focus';

afterEach(() => {
  document.body.innerHTML = '';
});

it('a dialog button that turns disabled after a click gives focus back to its dialog', async () => {
  document.body.innerHTML = `
    <main><button>Behind</button></main>
    <div class="dialog" role="dialog" aria-modal="true" tabindex="-1"><input aria-label="Name"><button id="save">Save</button></div>`;
  const stop = installFocusRescue();
  const save = document.getElementById('save') as HTMLButtonElement;
  save.focus();
  save.disabled = true;
  save.blur(); // what the webview does to a focused control that turns disabled
  await new Promise((r) => setTimeout(r, 10));
  // Not <body>: from there Tab would leave the modal for the page behind it.
  expect(document.activeElement).toBe(document.querySelector('.dialog'));
  stop();
});

it('the last row of a list that an empty state replaced gives focus to the pane, not the page', async () => {
  document.body.innerHTML = `
    <section class="lib"><button id="filters">Filters</button>
      <div class="lib-body"><div role="list"><div data-index="0"><button id="row">makbuz_150</button></div></div></div>
    </section>`;
  const stop = installFocusRescue();
  (document.getElementById('row') as HTMLElement).focus();
  document.querySelector('.lib-body')!.innerHTML = '<p>No matches</p>';
  await new Promise((r) => setTimeout(r, 10));
  expect(document.activeElement?.id).toBe('filters');
  stop();
});
