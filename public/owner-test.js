const output = document.querySelector("output");
async function submitOwnerTest(action) {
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
        hash: document.querySelector("input").value,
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
