// Planning only. No access to payment, provider or deployment credentials.
// Inputs represent one month. Prices include any tax. Outputs are in GBP
// except where marked USD. Keep full precision until display.
export function scenario({
  workspaces,
  grossGBP,
  serviceGBP,
  fixedGBP,
  plain = 0,
  linked = 0,
  identities = 0,
  readbacks = 0,
  metrics = 0,
  gbpPerUSD = 0.8,
  tax = 0.2,
  cardRate = 0.015,
  billingRate = 0.007,
  cardFixedGBP = 0.2,
  target = 0.7,
}) {
  const counts = [workspaces, plain, linked, identities, readbacks, metrics];
  if (
    counts.some((n) => !Number.isSafeInteger(n) || n < 0) ||
    workspaces === 0 ||
    [
      grossGBP,
      serviceGBP,
      fixedGBP,
      tax,
      gbpPerUSD,
      cardRate,
      billingRate,
      cardFixedGBP,
      target,
    ].some((n) => !Number.isFinite(n) || n < 0) ||
    gbpPerUSD === 0 ||
    target >= 1 ||
    cardRate + billingRate >= 1
  )
    throw new RangeError("Invalid scenario");
  const revenue = grossGBP / (1 + tax);
  const fees =
    grossGBP === 0 ? 0 : cardFixedGBP + grossGBP * (cardRate + billingRate);
  const available = revenue - fees - serviceGBP - fixedGBP / workspaces;
  const xUSD =
    plain * 0.015 +
    linked * 0.2 +
    identities * 0.01 +
    (readbacks + metrics) * 0.005;
  const xGBP = xUSD * gbpPerUSD;
  const denominator = (1 - target) / (1 + tax) - cardRate - billingRate;
  return {
    workspaces,
    grossGBP,
    revenue,
    fees,
    serviceGBP,
    fixedShare: fixedGBP / workspaces,
    xUSD,
    xGBP,
    customerFunded: available,
    companyFunded: available - xGBP,
    margin: revenue ? available / revenue : null,
    marginWithX: revenue ? (available - xGBP) / revenue : null,
    monthlyContribution: workspaces * available,
    monthlyContributionWithX: workspaces * (available - xGBP),
    grossAtTarget:
      denominator > 0
        ? (serviceGBP + fixedGBP / workspaces + cardFixedGBP) / denominator
        : null,
    maxServiceAtTarget: revenue * (1 - target) - fees - fixedGBP / workspaces,
  };
}
