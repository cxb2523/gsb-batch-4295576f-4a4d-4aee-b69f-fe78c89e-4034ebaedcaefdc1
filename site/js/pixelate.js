import { averageBlocks, blockGrid, blockSizeBucket, fitWithin, pixelatedFileName, saveSize } from './pixelate-math.js?v=4';
import { createImageLoadChain } from './image-load-chain.js?v=1';

const canvas = document.getElementById('canvas');
const context = canvas.getContext('2d');
const fileInput = document.getElementById('file');
const blockSizeInput = document.getElementById('block-size');
const blockSizeOutput = document.getElementById('block-size-value');
const downloadButton = document.getElementById('download');
const status = document.getElementById('status');

// The source picture, already scaled to the working size, drawn smooth.
const source = document.createElement('canvas');
const sourceContext = source.getContext('2d', { willReadFrequently: true });
let sourcePixels = null;
// The small grid of blocks, one pixel per block, stretched back up without smoothing.
const grid = document.createElement('canvas');
const gridContext = grid.getContext('2d');

// The one committed current image. `null` is the no-picture state, in which the
// Save button is disabled and its click handler refuses to export. Every field
// that export or the status line needs lives here and is reset together.
let current = null;

function render() {
  // Keep the readout in sync even when there is no picture yet; moving the
  // slider on an empty page must never throw, and the next loaded image renders
  // at whatever value the slider currently has.
  const blockSize = Number(blockSizeInput.value);
  blockSizeOutput.value = `${blockSize}px`;
  if (!sourcePixels) return;
  const { columns, rows } = blockGrid(source.width, source.height, blockSize);
  grid.width = columns;
  grid.height = rows;
  const blocks = averageBlocks(sourcePixels, source.width, source.height, columns, rows);
  gridContext.putImageData(new ImageData(blocks, columns, rows), 0, 0);
  canvas.width = source.width;
  canvas.height = source.height;
  context.imageSmoothingEnabled = false;
  context.drawImage(grid, 0, 0, columns, rows, 0, 0, canvas.width, canvas.height);
}

// Applies the newest decoded bitmap as the current image. Runs only for the
// chain's latest generation, so a late older decode can never reach here.
function commitImage(image, request) {
  const { width, height } = fitWithin(image.width, image.height);
  source.width = width;
  source.height = height;
  sourceContext.drawImage(image, 0, 0, width, height);
  sourcePixels = sourceContext.getImageData(0, 0, width, height).data;
  current = {
    name: request.name,
    originalWidth: image.width,
    originalHeight: image.height,
  };
  canvas.setAttribute('aria-label', `${request.name}, pixelated`);
  downloadButton.disabled = false;
  render();
  status.textContent = `Pixelating ${request.name}`;
}

// The message for a reset request: explicit non-image text wins, then the
// source-specific failure wording.
function resetMessage(request, error) {
  if (!request) return '';
  if (request.emptyMessage) return request.emptyMessage;
  if (request.kind === 'demo') {
    return 'The example picture failed to load. Choose your own photo above.';
  }
  const detail = error && error.message ? error.message : String(error || 'unknown error');
  return `Couldn't open ${request.name} as an image (${detail}).`;
}

// Returns the whole page to the no-picture state in one place: the visible
// canvas and the export grid are cleared, the button is disabled, and the
// original size and file name are forgotten. After this, Save cannot write the
// previous picture even if its handler is invoked directly.
function resetToEmpty(request, error) {
  current = null;
  sourcePixels = null;
  sourceContext.clearRect(0, 0, source.width, source.height);
  gridContext.clearRect(0, 0, grid.width, grid.height);
  context.clearRect(0, 0, canvas.width, canvas.height);
  canvas.setAttribute('aria-label', 'No picture loaded');
  downloadButton.disabled = true;
  status.textContent = resetMessage(request, error);
}

// All picture sources (user files and the example) go through this one chain.
const loadChain = createImageLoadChain({
  commit: commitImage,
  reset: resetToEmpty,
});

// Read-only snapshot for automated checks; the UI itself only uses `current`.
window.__pixelate = Object.freeze({
  get state() {
    return current
      ? { hasImage: true, name: current.name, originalWidth: current.originalWidth, originalHeight: current.originalHeight }
      : { hasImage: false, name: '', originalWidth: 0, originalHeight: 0 };
  },
  get generation() {
    return loadChain.latestGeneration;
  },
});

fileInput.addEventListener('change', () => {
  const file = fileInput.files && fileInput.files[0];
  if (!file) return;
  if (!file.type.startsWith('image/')) {
    // A non-image selection is a new request that immediately supersedes any
    // decode still in flight and puts the page in the empty state.
    loadChain.clear({
      kind: 'file',
      name: file.name,
      emptyMessage: `${file.name} isn't an image. Pick a JPEG, PNG, WebP or GIF.`,
    });
    return;
  }
  // Every selection is a fresh generation; a slow earlier decode is discarded
  // by the chain even if it resolves after this request.
  void loadChain
    .load({
      kind: 'file',
      name: file.name,
      // Decodes the file as an image only; nothing in it is ever run or uploaded.
      decode: () => createImageBitmap(file),
    })
    .then((result) => {
      if (result.outcome === 'committed') window.plausible?.('Photo Loaded');
    });
});

blockSizeInput.addEventListener('input', render);

// Saves at the original photo's size: the block grid is stretched up without smoothing,
// so the blocks look the same as on screen, just with more pixels each.
downloadButton.addEventListener('click', () => {
  if (!current || !sourcePixels) return;
  const { name, originalWidth, originalHeight } = current;
  const { width, height, capped } = saveSize(originalWidth, originalHeight);
  const output = document.createElement('canvas');
  output.width = width;
  output.height = height;
  const outputContext = output.getContext('2d');
  outputContext.imageSmoothingEnabled = false;
  outputContext.drawImage(grid, 0, 0, grid.width, grid.height, 0, 0, width, height);
  output.toBlob((blob) => {
    if (!blob) {
      status.textContent = 'Saving failed: the browser could not encode the image.';
      return;
    }
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = pixelatedFileName(name);
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 1000);
    status.textContent = capped
      ? `Saved at ${width}×${height}, the largest size this page saves (your photo is ${originalWidth}×${originalHeight}).`
      : `Saved ${link.download} at ${width}×${height}.`;
    window.plausible?.('Download', { props: { block_size: blockSizeBucket(Number(blockSizeInput.value)) } });
  }, 'image/png');
});

// The example picture uses the exact same chain and state as a user choice: its
// load is just the first generation, so a late example can never overwrite a
// photo the visitor picked in the meantime.
function loadExample() {
  return new Promise((resolve, reject) => {
    const demo = new Image();
    demo.addEventListener('load', () => {
      createImageBitmap(demo).then(resolve, reject);
    }, { once: true });
    demo.addEventListener('error', () => {
      reject(new Error('example image failed to load'));
    }, { once: true });
    demo.src = 'img/lil-bub.jpg';
  });
}

void loadChain.load({ kind: 'demo', name: 'lil-bub.jpg', decode: loadExample });

// Copy link, for the share row in the footer.
const copyLinkButton = document.getElementById('copy-link');
const shareStatus = document.getElementById('share-status');
copyLinkButton.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText('https://pixelate.joekarlsson.com/');
    shareStatus.textContent = 'Link copied.';
    window.plausible?.('Share', { props: { method: 'copy' } });
  } catch (error) {
    shareStatus.textContent = `Couldn't copy the link (${error.message}). It's https://pixelate.joekarlsson.com/`;
  }
});
