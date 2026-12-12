# Engineering manager: park-redesign-2

The first pass is draft pull request 30 (merged into this branch). The second pass runs as feature
lanes, each in its own checkout, merged into the feature branch one by one; then a fidelity pass.

| Lane | Scope                        | Modules it may change                         |
| ---- | ---------------------------- | --------------------------------------------- |
| A    | Messaging                    | communications, workforce (reads)             |
| B    | Game answers and game day    | competition, scheduling, facilities           |
| C    | Money at the point of paying | finance                                       |
| D    | Desk and schedule rules      | enrollment, scheduling, entry, support        |
| E    | People and account           | identity, communications (preferences), entry |
| F    | Fidelity (after the lanes)   | clients only                                  |

Number ranges, so lanes never pick the same identifier:

| Thing                              | A              | B                                        | C                                                                 | D                                              | E                                        |
| ---------------------------------- | -------------- | ---------------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------- | ---------------------------------------- |
| Core migration (capability checks) | 0021           | 0022                                     | 0023                                                              | 0024                                           | 0025                                     |
| Module migrations                  | 1073 to 1076   | 0306 to 0309, 0476 to 0479, 0976 to 0978 | 0698 and 0699 only (finance has no other free numbers above 0697) | 0310 to 0313, 0532 to 0535, 0881 to 0883, 1181 | 0182 to 0185, 1077 to 1079, 0884 to 0886 |
| Decision records                   | DEC-108 to 111 | DEC-112 to 115                           | DEC-116 to 119                                                    | DEC-120 to 123                                 | DEC-124 to 128                           |
| Proposed amendments                | PA-12, PA-13   | PA-14, PA-15                             | PA-16, PA-17                                                      | PA-18, PA-19                                   | PA-20 to PA-22                           |
| Demo ports (`DEMO_PORT_OFFSET`)    | 100            | 200                                      | 300                                                               | 400                                            | 500                                      |

Each core migration widens the capability checks to the list as that lane knows it; the lists are
made cumulative when lanes are merged (0021 to 0025 apply in order). Each lane ends with: its tests
green, type check and lint clean, the lane's rows in `docs/design/park-redesign-2.md` filled in, a
list of backend added. The full `pnpm verify` runs on the feature branch after each merge.
