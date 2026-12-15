const output = document.querySelector("output");
async function submitOwnerTest(action, native = false) {
  output.textContent = "Checking owner session…";
  try {
    const session = await (
      await fetch("/api/session", { cache: "no-store" })
    ).json();
    if (!session.csrf) throw Error("Sign in at /app before continuing.");
    const response = await fetch("/api/owner-test", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-csrf-token": session.csrf,
      },
      body: JSON.stringify({
        action,
        native,
        hash: native ? select.value : document.querySelector("input").value,
      }),
    });
    const body = await response.json();
    output.textContent = JSON.stringify(body);
  } catch (e) {
    output.textContent = e.message;
  }
}
document.querySelector("form").onsubmit = (e) => {
  e.preventDefault();
  submitOwnerTest("approve");
};
document.querySelector("#stop").onclick = () => submitOwnerTest("stop");

const select = document.querySelector("#native");
const grantButton = document.querySelector("#approve-native");
select.onchange = () => {
  grantButton.disabled = !select.value;
};
grantButton.onclick = async () => {
  grantButton.disabled = true;
  await submitOwnerTest("approve", true);
};
document.querySelector("#stop-native").onclick = () =>
  submitOwnerTest("stop", true);
async function connections() {
  const response = await fetch("/api/grants", { cache: "no-store" });
  if (!response.ok) return;
  for (const grant of await response.json()) {
    if (
      /^ChatGPT-[0-9a-f-]{36}$/.test(grant.actor) &&
      !grant.revoked_at &&
      grant.expires_at > Date.now() + 10800000
    )
      select.add(new Option(grant.actor, grant.id));
  }
}
connections().catch(() => {
  output.textContent = "Unable to load grants.";
});
