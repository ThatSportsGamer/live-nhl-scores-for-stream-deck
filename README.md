# Live NHL Scores: Stream Deck Plugin

![Live NHL Scores in action](assets/LiveNHLScoresThumbnail.png)

A Stream Deck plugin that shows live hockey scores directly on your keys—**NHL, AHL, ECHL, PWHL, and Division I men's and women's college hockey**. Two actions: **Live NHL Scores** tracks one team per key, and **Live NHL Scoreboard** fills your keys with today's games for a league. Keys update automatically every 30 seconds.

![Live NHL Scores Plugin](https://img.shields.io/badge/Stream%20Deck-Plugin-blue) ![Version](https://img.shields.io/badge/version-1.4-green) [![Elgato Marketplace](https://img.shields.io/badge/Elgato-Marketplace-black)](https://marketplace.elgato.com/product/live-nhl-scores-b463d273-9e52-4062-bfba-c30089b0c677)

---

## Features

- **Six leagues:** NHL, AHL, ECHL, and PWHL (106 teams), plus Division I men's college (62 teams) and women's college (45 teams)
- **Search by name or city:** type a team or location in the settings panel for instant results across every league (college results are tagged NCAA M or NCAA W)
- **Browse by league and division:** or pick a league, then a division (a conference for men's college; women's college is one A-to-Z list), then a team from the dropdowns
- **Live scores:** shows away score, home score, and current period/time while a game is in progress
- **Pregame:** the two teams stacked (`TOR` over `@ BOS`) and the start time; on off days, your team's next game with its day and time
- **Final scores:** shows the final score with a "Final", "Final/OT", or "Final/SO" label
- **Goal lamp:** when either team scores, the key plays a few seconds of red goal light on the scoring team's color; for NHL games it's followed by a short card with the team and type of goal (e.g. WSH / PPG +1—EV, PPG, SHG, EN, PS), and for AHL/ECHL/PWHL/college games a GOAL +1 card (on by default; turn it off per key in settings to get a quick solid flash in the scoring team's primary color instead)
- **Custom key background:** pick any color and opacity for the key background in settings
- **Custom link:** send key presses to any URL you choose instead of Gamecenter
- **Browser shortcut:** press any key to open that game's recap or gamecenter
- **No-flicker updates:** keys only redraw when the display actually changes
- **Multi-key support:** add as many team keys as you want, each refreshes independently
- **Live NHL Scoreboard action:** a second action that lays out today's games for the NHL, AHL, ECHL, PWHL, or college (all of Division I, the poll, or one conference), one game per key, with the goal lamp on every goal. Different boards can live on different pages (or share one, each with its own background color)

---

## Recent Updates

**v1.4.0.0**
- New: Division I men's and women's college hockey. Pick "Men's college (D-I)" or "Women's college (D-I)" under League, then a conference (men's) and a school, or just search (results are tagged NCAA M and NCAA W). 62 men's and 45 women's teams, from ESPN
- Goals get the goal lamp and a GOAL +1 card, finals get fireworks in the school's color, and a key press opens ESPN Gamecast. Overtime finals read "Final/OT", and a game that ends tied shows the tied score with no fireworks
- New on the Scoreboard: for college, a Show list picks all of Division I, the USCHO poll (Top 20 men, Top 15 women; a game shows if either team is ranked), or one men's conference, and Order sorts by puck drop or by ranking
- Long team abbreviations shrink just enough to fit the score lines

**v1.3.1.0**
- New: preseason games get a green PRE day line: "PRE Today" on game day, "PRE Sun" within the week, and "PRE 12/1" further out. Works for the NHL, AHL, ECHL, and PWHL
- New: in the offseason, a team key shows the team over "Offseason" instead of "No Game". Keys look ahead two weeks for the next game; nothing in that window counts as the offseason
- New: an offseason Scoreboard shows the league over "Offseason" on its first key, with the rest blank

**v1.3.0.0**
- New: the **PWHL**. All 12 teams for 2026-27 are in, including the four new ones (Detroit Clutch, Hamilton Havoc, San Jose Sea Lions, Vegas Vanguards). Track a team on its own key or pick PWHL for a Scoreboard (up to 6 keys). Goals get the goal lamp and a GOAL +1 card, finals get fireworks, and a key press opens the game's page on thepwhl.com
- Team search and the league dropdown include the PWHL, with teams grouped by East and West
- Shorter settings panels (the details are in the README), and the Scoreboard board hint is fixed: it now says how many touching keys a change applies to

Older updates: see the full version history in [CHANGELOG.md](CHANGELOG.md).

---

## Requirements

- [Elgato Stream Deck](https://www.elgato.com/stream-deck) hardware
- [Stream Deck software](https://www.elgato.com/downloads) version 7.1 or later (Mac or Windows)
- No account required—the plugin uses each league's free public API

---

## Installation

**Elgato Marketplace (recommended)**

1. Open **[Live NHL Scores on the Elgato Marketplace](https://marketplace.elgato.com/product/live-nhl-scores-b463d273-9e52-4062-bfba-c30089b0c677)** and install it from there
2. The plugin will appear in the Stream Deck action picker under **Live NHL Scores**

**Manual install**

1. Download the latest **`Live NHL Scores.streamDeckPlugin`** from the [Releases](../../releases) page
2. Double-click the file—Stream Deck will install it automatically

---

## Setup

1. Drag the **Live NHL Scores** action onto any key
2. In the settings panel on the right, either:
   - Type your team's name or city into the search box and pick it from the results, or
   - Choose a league (NHL, AHL, ECHL, PWHL, Men's college (D-I), or Women's college (D-I)), optionally a division or conference, then your team from the dropdown
3. Press the key anytime to open that game's recap or gamecenter

That's it. The key will load your team's game within a few seconds and refresh every 30 seconds from there.

**Scoreboard:**

1. Drag the **Live NHL Scoreboard** action onto as many keys as you want. 16 keys fits any NHL night
2. In the settings panel, pick the league (NHL, AHL, ECHL, PWHL, or a college league; for college, also what to show and the order), the fill order, whether finals move to the end, the goal lamp, and an optional background color. Changes apply to the whole board the key is part of

---

## What the Key Shows

![Live NHL Scores key states](assets/button-states.png)

**Before the game** (later in the week; the day is gray):
```
TOR
@ BOS
Thursday
7:00 PM
```

**Game day:**
```
TOR
@ BOS
7:00 PM
```

**Live game:**
```
TOR  2
BOS  1
2nd 14:22
```

**Overtime:**
```
TOR  2
BOS  1
OT 3:05
```

**Final score:**
```
TOR  2
BOS  1
Final
```

**Final (OT/SO):**
```
TOR  2
BOS  1
Final/OT
```

**Off day** (your team's next game—the weekday, or the date when it's a week or more away; keys look two weeks ahead):
```
TOR
@ BOS
Thursday
7:00 PM
```

**Preseason** (a green PRE day line: `PRE Today`, the weekday within the week, or the date further out):
```
MIN
@ VGS
PRE Sun
7:00 PM
```

**Offseason** (nothing scheduled in the next two weeks):
```
 TOR
Offseason
```

---

## The Scoreboard

![Live NHL Scoreboard showing a night of NHL games](assets/LiveNHLScoreboardInAction.png)

Each **Live NHL Scoreboard** key is one of today's games, in start-time order. The keys look and act just like the team keys above, including the goal lamp and goal card on every goal and fireworks at the final.

- **League:** NHL, AHL, ECHL, PWHL, Men's college (D-I), or Women's college (D-I), set per board. The dropdown shows the most keys each pro league can need (NHL: 16, AHL: 16, ECHL: 15, PWHL: 6)
- **College: Show and Order:** a college board shows **All Division I** (men up to 31 keys, women up to 23), the **USCHO poll** (Top 20 men, Top 15 women; a game shows if either team is ranked), or **one men's conference** (ESPN doesn't group the women's teams by conference). **Order** is puck drop or ranking (the best-ranked team in each game first). Keys don't show the rankings
- **More games than keys:** the last key shows `+N more`. **More keys than games:** the extra keys show `No Game`. Pressing either opens the league's scores page (ESPN's for college)
- **Fill order:** top-to-bottom (default) or left-to-right. **Finals last:** optionally move finished games to the end
- **Tip for smaller Stream Decks** (Mini, Neo, a 15-key MK.2): turn on finals last, so live and upcoming games keep their keys and finished games move to the `+N more` key.
- **Day change:** the board keeps today's games until 5:00 AM Eastern (2:00 AM Pacific), then moves to the next day. On a day with no games it shows the next game day's schedule (each key shows the day and time on their own lines). It looks two weeks ahead at most; with nothing in that window, the first key shows the league over `Offseason` and the rest go blank.
- **Multiple boards:** each key remembers its own settings, so different pages can show different leagues, and boards can share a page too: give each its own background color to tell them apart. Keys with the same settings join one board even if they don't touch. A settings change covers the key and every touching key with the same settings, so leave a gap if you want to change one group on its own. New Scoreboard keys start with "Select a League" until you pick one, and changing one key only changes that key (keys placed side by side with the same settings still move together)
- **Multiple Stream Decks:** each deck (including a Virtual Stream Deck or Stream Deck Mobile) gets its own boards

![An NHL board and an AHL board on one Stream Deck XL page](assets/LiveNHLScoreboardLeagues.png)

---

## How It Works

NHL scores come from the [NHL's free public API](https://api-web.nhle.com). AHL, ECHL, and PWHL scores come from the HockeyTech/LeagueStat feed at `lscluster.hockeytech.com`—the same backend that powers theahl.com, echl.com, and thepwhl.com. College scores, teams, and conferences come from ESPN's public scoreboard and standings. All are polled once every 30 seconds per key. Scoreboard keys share one request per league per refresh, however many boards you set up. No API key or account is required for either. The plugin is fully self-contained—it uses only Node.js built-in modules and requires no external dependencies.

The schedule holds on the current day's games until 5 AM Eastern, i.e. 2 AM Pacific (NHL) or within a rolling multi-day window (AHL/ECHL/PWHL), so late-running games and off days stay sensible on the key.

---

## Uninstalling

Open Stream Deck → Preferences → Plugins, select **Live NHL Scores**, and click the **−** key.

---

## Contributing

Bug reports and feature requests are welcome—open an [Issue](../../issues) to get started.

---

## Disclaimer

This plugin is not affiliated with, endorsed by, or sponsored by the National Hockey League, American Hockey League, ECHL, Professional Women's Hockey League, NCAA, ESPN, or any of their member clubs or schools. NHL data is sourced from the NHL's public API; AHL, ECHL, and PWHL data is sourced from the HockeyTech/LeagueStat feed used by theahl.com, echl.com, and thepwhl.com; college data is sourced from ESPN's public API. This plugin is intended for individual, personal, non-commercial use only.

---

## Credits

Created by **T.J. Lauerman aka ThatSportsGamer**

Created with Claude Cowork by Anthropic

Data provided by the [NHL API](https://api-web.nhle.com)
