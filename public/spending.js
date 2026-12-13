export async function renderSpending(root, api, action, navigate) {
  const state = await api("/api/spending");
  const node = (tag, text) => {
    const n = document.createElement(tag);
    n.textContent = text;
    return n;
  };
  const refresh = () => renderSpending(root, api, action, navigate);
  const button = (label, run) => {
    const b = node("button", label);
    b.type = "button";
    b.onclick = () =>
      action(async () => {
        b.disabled = true;
        try {
          await run();
        } finally {
          b.disabled = false;
        }
      });
    return b;
  };
  const controls = node("div", "");
  const labels = {
    requests: "Workspace actions",
    deliveries: "Publishing attempts",
    provider: "Social API requests",
    source: "Source checks",
    model: "AI attempts",
    heartbeat: "Runtime heartbeats",
  };
  controls.append(
    node(
      "p",
      state.until
        ? state.plan +
            " · capacity ends " +
            new Date(state.until).toLocaleString("en-GB")
        : "Preview · no active paid capacity.",
    ),
  );
  if (state.until) {
    controls.append(
      node(
        "p",
        "Set a lower limit or enter zero to pause. Limits persist across renewals. They cannot increase plan capacity.",
      ),
    );
    for (const m of state.allowances) {
      const row = node("p", ""),
        label = node(
          "label",
          labels[m.meter] +
            " · " +
            m.used +
            " of " +
            m.cap +
            " used. " +
            (m.warning
              ? m.remaining === 0
                ? "Paused. "
                : "At least 80% used. "
              : ""),
        );
      const input = node("input", "");
      input.type = "number";
      input.min = "0";
      input.max = String(m.max);
      input.required = true;
      input.value = String(m.cap);
      label.append(input);
      row.append(
        label,
        button("Set limit", async () => {
          if (!input.reportValidity()) return;
          await api("/api/spending", {
            action: "limit",
            meter: m.meter,
            cap: input.valueAsNumber,
          });
          await refresh();
        }),
      );
      controls.append(row);
    }
  }
  controls.append(
    node("h4", "X spending permissions"),
    node(
      "p",
      "Each X post requires a US$0.20 posting reserve and a US$0.005 readback reserve together. Identity checks reserve US$0.01 and metrics US$0.005. An uncertain attempt retains its reserve. Each permission covers one operation and executor. No automatic top-ups.",
    ),
  );
  for (const p of state.providers) {
    const row = node(
      "p",
      p.operation +
        " · " +
        p.id.slice(0, 8) +
        " · " +
        (p.closed
          ? "Checkout closed"
          : p.revoked
            ? p.settled
              ? "Stopped · payment recorded"
              : "Stopped · awaiting checkout reconciliation"
            : p.expires < Date.now()
              ? "Expired"
              : !p.settled
                ? "Awaiting payment or settlement"
                : !p.available
                  ? "Unavailable · check payment evidence"
                  : "US$" +
                    ((p.capacity - p.reserved) / 1000000).toFixed(3) +
                    " remaining") +
        " · expires " +
        new Date(p.expires).toLocaleString("en-GB") +
        " ",
    );
    if (!p.revoked && p.expires > Date.now())
      row.append(
        button("Stop spending", async () => {
          await api("/api/spending", { action: "revoke", id: p.id });
          await refresh();
        }),
      );
    controls.append(row);
  }
  if (state.offer && state.until) {
    const { amount, capacity } = state.offer;
    const select = (name, options) => {
      const s = node("select", "");
      s.setAttribute("aria-label", name);
      for (const [id, text] of options) {
        const o = node("option", text);
        o.value = id;
        s.append(o);
      }
      return s;
    };
    const operation = select("X operation", [
      ["x.create", "Post or reply"],
      ["x.identity", "Identity check"],
      ["x.verify", "Readback"],
      ["x.metrics", "Metrics"],
    ]);
    const executors = [
      { executor: "owner", label: "Owner only" },
      { executor: "background", label: "Hosted background jobs" },
    ];
    for (const a of state.agents)
      executors.push({
        executor: "grant",
        grant: a.id,
        label: "Agent · " + a.name + " · " + a.id.slice(0, 8),
      });
    for (const m of state.machines) {
      executors.push({
        executor: "runtime",
        installation: m.id,
        label: "Local · " + m.name + " · " + m.id.slice(0, 8),
      });
      for (const a of state.agents)
        executors.push({
          executor: "runtimeGrant",
          installation: m.id,
          grant: a.id,
          label:
            m.name +
            " · " +
            m.id.slice(0, 8) +
            " + " +
            a.name +
            " · " +
            a.id.slice(0, 8),
        });
    }
    const executor = select(
      "Spending permission",
      executors.map((e, i) => [String(i), e.label]),
    );
    const id = crypto.randomUUID();
    controls.append(
      node(
        "p",
        "One-off charge of US$" +
          (amount / 100).toFixed(2) +
          " for US$" +
          (capacity / 1e6).toFixed(3) +
          " of X usage. Any applicable tax is included. Stripe saves the billing address to your billing profile. Ends after 30 days or at the end of this subscription period, whichever comes first. Stopping a permission does not request a refund.",
      ),
      operation,
      executor,
      button("Approve and continue to Stripe", async () => {
        const { label, ...selected } = executors[Number(executor.value)];
        const order = await api("/api/spending/checkout", {
          id,
          amount,
          capacity,
          operation: operation.value,
          ...selected,
          accept: true,
        });
        navigate(order.url, ["checkout.stripe.com"]);
      }),
    );
  } else
    controls.append(
      node(
        "p",
        "X purchases are unavailable. No usage will be funded automatically.",
      ),
    );
  root.replaceChildren(controls);
}
