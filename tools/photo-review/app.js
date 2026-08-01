const state = { photos: [], decisions: {}, filtered: [], index: 0, filter: 'all', saving: 0 };
const elements = {
  photo: document.querySelector('#photo'),
  date: document.querySelector('#photo-date'),
  position: document.querySelector('#position'),
  stamp: document.querySelector('#decision-stamp'),
  neighbours: document.querySelector('#neighbours'),
  reviewed: document.querySelector('#reviewed-count'),
  deletions: document.querySelector('#delete-count'),
  previous: document.querySelector('#previous'),
  next: document.querySelector('#next'),
  loading: document.querySelector('#loading'),
  toast: document.querySelector('#toast'),
};

const response = await fetch('/api/photos');
if (!response.ok) throw new Error('Could not load the photo review.');
const payload = await response.json();
state.photos = payload.photos;
state.decisions = payload.decisions;
applyFilter('all', firstUnreviewedIndex());
elements.loading.classList.add('hidden');

document.querySelector('#previous').addEventListener('click', () => move(-1));
document.querySelector('#next').addEventListener('click', () => move(1));
document.querySelector('#keep').addEventListener('click', () => decide('keep'));
document.querySelector('#delete').addEventListener('click', () => decide('delete'));
document.querySelector('#unreviewed').addEventListener('click', () => decide('unreviewed', false));
for (const button of document.querySelectorAll('.filter')) {
  button.addEventListener('click', () => applyFilter(button.dataset.filter));
}
window.addEventListener('keydown', (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey) return;
  const key = event.key.toLowerCase();
  if (key === 'arrowleft') move(-1);
  else if (key === 'arrowright') move(1);
  else if (key === 'k') decide('keep');
  else if (key === 'd') decide('delete');
  else if (key === 'u') decide('unreviewed', false);
  else return;
  event.preventDefault();
});

function firstUnreviewedIndex() {
  const index = state.photos.findIndex(({ id }) => !state.decisions[id]);
  return index < 0 ? 0 : index;
}

function applyFilter(filter, preferredPhotoIndex = null) {
  const activePhoto =
    preferredPhotoIndex === null ? state.filtered[state.index] : state.photos[preferredPhotoIndex];
  state.filter = filter;
  state.filtered = state.photos.filter(({ id }) => {
    if (filter === 'unreviewed') return !state.decisions[id];
    if (filter === 'delete') return state.decisions[id] === 'delete';
    return true;
  });
  const matchingIndex = activePhoto
    ? state.filtered.findIndex(({ id }) => id === activePhoto.id)
    : -1;
  state.index = matchingIndex >= 0 ? matchingIndex : 0;
  for (const button of document.querySelectorAll('.filter')) {
    button.classList.toggle('active', button.dataset.filter === filter);
  }
  render();
}

function move(delta) {
  if (!state.filtered.length) return;
  state.index = Math.min(state.filtered.length - 1, Math.max(0, state.index + delta));
  render();
}

async function decide(decision, advance = true) {
  const photo = state.filtered[state.index];
  if (!photo) return;
  const previousDecision = state.decisions[photo.id];
  if (decision === 'unreviewed') delete state.decisions[photo.id];
  else state.decisions[photo.id] = decision;
  if (state.filter !== 'all') applyFilter(state.filter);
  else {
    if (advance && state.index < state.filtered.length - 1) state.index += 1;
    render();
  }
  state.saving += 1;
  try {
    const saveResponse = await fetch('/api/decision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: photo.id, decision }),
    });
    if (!saveResponse.ok) throw new Error('Save failed.');
    showToast(decision === 'delete' ? 'Marked for deletion' : decision === 'keep' ? 'Kept' : 'Label cleared');
  } catch {
    if (previousDecision) state.decisions[photo.id] = previousDecision;
    else delete state.decisions[photo.id];
    showToast('Could not save—please try again');
    render();
  } finally {
    state.saving -= 1;
  }
}

function render() {
  updateCounts();
  const photo = state.filtered[state.index];
  if (!photo) {
    elements.photo.removeAttribute('src');
    elements.photo.alt = '';
    elements.date.textContent = 'No photos in this view';
    elements.position.textContent = '—';
    elements.stamp.className = 'decision-stamp';
    elements.neighbours.replaceChildren();
    elements.previous.disabled = true;
    elements.next.disabled = true;
    return;
  }
  elements.photo.src = photo.spotlight_path;
  elements.photo.alt = `Japan cycling photo taken on ${photo.capture_date}`;
  elements.date.textContent = new Intl.DateTimeFormat('en-AU', {
    day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Asia/Tokyo',
  }).format(new Date(photo.capture_time));
  elements.position.textContent = `${state.index + 1} / ${state.filtered.length}`;
  const decision = state.decisions[photo.id];
  elements.stamp.className = `decision-stamp ${decision ?? ''}`;
  elements.stamp.textContent = decision === 'delete' ? 'Delete' : decision === 'keep' ? 'Keep' : '';
  elements.previous.disabled = state.index === 0;
  elements.next.disabled = state.index === state.filtered.length - 1;
  renderNeighbours();
  preload(state.filtered[state.index + 1]?.spotlight_path);
}

function renderNeighbours() {
  const start = Math.max(0, Math.min(state.filtered.length - 7, state.index - 3));
  const neighbours = state.filtered.slice(start, start + 7);
  elements.neighbours.replaceChildren(
    ...neighbours.map((photo, offset) => {
      const button = document.createElement('button');
      const photoIndex = start + offset;
      button.className = `neighbour ${photoIndex === state.index ? 'current' : ''} ${
        state.decisions[photo.id] === 'delete' ? 'marked' : ''
      }`;
      button.setAttribute('aria-label', `Open photo ${photoIndex + 1}`);
      const image = document.createElement('img');
      image.src = photo.thumbnail_path;
      image.alt = '';
      image.loading = 'lazy';
      button.append(image);
      button.addEventListener('click', () => {
        state.index = photoIndex;
        render();
      });
      return button;
    }),
  );
}

function updateCounts() {
  const decisions = Object.values(state.decisions);
  elements.reviewed.textContent = decisions.length.toLocaleString();
  elements.deletions.textContent = decisions.filter((decision) => decision === 'delete').length.toLocaleString();
}

let toastTimer;
function showToast(message) {
  clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.classList.add('visible');
  toastTimer = setTimeout(() => elements.toast.classList.remove('visible'), 1200);
}

function preload(path) {
  if (!path) return;
  const image = new Image();
  image.src = path;
}
