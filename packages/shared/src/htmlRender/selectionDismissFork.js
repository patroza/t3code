// The browser announces a selection up to a frame late, so a report of the selection that Escape just
// closed can follow it and would open the menu again. A new press or key may select the same text anew.
let dismissed = null;

function forget(event) {
  if (event.key !== "Escape") dismissed = null;
}
window.addEventListener("pointerdown", forget, true);
window.addEventListener("keydown", forget, true);

export function rememberDismissedSelection() {
  const selection = document.getSelection();
  dismissed = selection?.rangeCount ? selection.getRangeAt(0).cloneRange() : null;
}

export function isDismissedSelection(range) {
  return (
    !!range &&
    !!dismissed &&
    range.startContainer === dismissed.startContainer &&
    range.startOffset === dismissed.startOffset &&
    range.endContainer === dismissed.endContainer &&
    range.endOffset === dismissed.endOffset
  );
}
