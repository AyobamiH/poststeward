"use strict";
const form = document.getElementById("review-login");
form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const status = document.getElementById("status");
  const button = form.querySelector("button");
  button.disabled = true;
  try {
    const response = await fetch("/oauth/reviewer", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.fromEntries(new FormData(form))),
    });
    if (!response.ok) throw new Error();
    form.hidden = true;
    status.textContent =
      "Signed in to the sample workspace. Return to the PostSteward connection window and choose Connect sample workspace within ten minutes.";
  } catch {
    status.textContent =
      "Could not sign in. Check your reviewer credentials and try again.";
  } finally {
    form.reset();
    button.disabled = false;
  }
});
