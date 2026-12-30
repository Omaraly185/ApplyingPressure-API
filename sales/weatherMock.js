// DEVELOPMENT ONLY. A made-up hourly forecast so the Sales Desk can be built
// and tried without a WeatherAPI.com key. It is only used when
// SALES_WEATHER_MOCK=1 and the server is not deployed (see pickProvider in
// weather.js). None of these numbers are real weather.
//
// Seven days from today, then nothing (so "weather pending" can be seen too):
//   day 0, 1: mild        day 2: cold early       day 3: windy all day
//   day 4: rain midday    day 5: snow in the morning   day 6: mild
const { parts, at, addDays } = require("./time");
const feelsLike = require("./feelsLike");

module.exports = function weatherMock({ now = () => Date.now() } = {}) {
  return {
    name: "mock",
    async hourly() {
      const out = new Map();
      const today = parts(now()).date;
      for (let d = 0; d < 7; d++) {
        const date = addDays(today, d);
        for (let h = 0; h < 24; h++) {
          const warm = Math.round(10 * Math.sin(((h - 9) / 24) * 2 * Math.PI));
          let hour = { tempF: 48 + warm, windMph: 6 + (h % 4), gustMph: 10 + (h % 5), rainPct: 5, snowPct: 0, willSnow: false, condition: "Sunny", icon: "", isDay: h >= 7 && h < 17 };
          if (d === 2) hour = { ...hour, tempF: 27 + Math.max(0, h - 6) * 2, condition: "Clear" };
          if (d === 3) hour = { ...hour, gustMph: 26 + (h % 7), windMph: 18, condition: "Windy" };
          if (d === 4 && h >= 11 && h < 15) hour = { ...hour, rainPct: 70, condition: "Light rain" };
          if (d === 5 && h < 12) hour = { ...hour, tempF: 36, snowPct: 60, willSnow: true, condition: "Light snow" };
          hour.feelsLikeF = feelsLike(hour.tempF, hour.windMph);
          hour.at = at(date, h * 60);
          out.set(`${date}|${h}`, hour);
        }
      }
      return out;
    },
  };
};
