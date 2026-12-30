// "Feels like": the temperature with the wind taken into account (the National
// Weather Service's wind chill formula). Used when a forecast source doesn't
// give its own figure. Above 50°F, or with almost no wind, it is just the
// temperature.
module.exports = function feelsLike(tempF, windMph) {
  if (!Number.isFinite(tempF)) return null;
  if (tempF > 50 || !Number.isFinite(windMph) || windMph <= 3) return Math.round(tempF);
  const v = Math.pow(windMph, 0.16);
  return Math.round(35.74 + 0.6215 * tempF - 35.75 * v + 0.4275 * tempF * v);
};
