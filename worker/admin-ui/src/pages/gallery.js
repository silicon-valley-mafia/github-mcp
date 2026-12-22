import { action, chips, demoStates, element, reviewBar, segments, undoToast } from "../ui/components.js";

export function galleryPage() {
  const examples = element("div");
  let changes = 0;
  const feedbackBox = element("div");
  const sheet = element("dialog");
  const title = element("h2", "Review sample changes");
  title.id = "sample-review-title";
  sheet.setAttribute("aria-labelledby", title.id);
  const cancelReview = action("Cancel review", () => sheet.close());
  const saveExample = action("Save example", () => {
    const previous = changes;
    changes = 0;
    update(0);
    sheet.close();
    feedbackBox.replaceChildren(undoToast("Example saved locally.", () => {
      changes += previous;
      update(changes);
      bar.querySelector("button").focus();
    }));
    feedbackBox.querySelector("button").focus();
  });
  sheet.append(title, element("p", "This preview does not change server settings."), cancelReview, saveExample);
  sheet.onkeydown = event => {
    if (event.key !== "Tab") return;
    event.preventDefault();
    if (document.activeElement === cancelReview) saveExample.focus();
    else cancelReview.focus();
  };
  const { bar, update } = reviewBar(() => sheet.showModal());
  function dirty() {
    changes++;
    update(changes);
  }
  examples.append(element("p", "Local design examples. Nothing on this page changes the server."), segments("Example layout", ["List", "Detail"], dirty),
    chips(["Alpha", "Beta"], dirty), demoStates(), feedbackBox, bar, sheet);
  return examples;
}
