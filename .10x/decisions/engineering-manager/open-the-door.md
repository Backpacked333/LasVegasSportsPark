# Engineering manager: open-the-door

M1, in order:

1. Merge pull request 36. **Done.**
2. **Done.** Faster checks (ADR-011): workflow, gate script, its test, the deploy workflow's list, documents.
3. **Done.** Dependency updates, one group at a time on the fast checks: workflow actions, the grouped minor
   updates, the major test tools, `react-router`. Close the single Expo 58 updates.
4. **Done.** Look through pull request 2 for anything not carried over, then close it.

M3 gets its own plan.

M2, one pull request each, merged when green. `CUSTOMER_WEB` stays off until the last one.

| #   | Part                                                                                           | Needs   |
| --- | ---------------------------------------------------------------------------------------------- | ------- |
| 1   | ADR-010, amendment PA-23, DEC-133 and DEC-134                                                  | nothing |
| 2   | API: the three web-session routes, the port to the sign-in service and its fake                | 1       |
| 3   | App: sign-in by full-page visit, session in memory, renewal across tabs, release storage       | 2       |
| 4   | App: a shared class opens signed out; sharing by web address; what a browser cannot do says so | 1       |
| 5   | API and app: back from the card page to the browser                                            | 3       |
| 6   | Serving: two addresses, the app's files in the image, links to app or browser, the switch      | 3       |
| 7   | Size: pages load by themselves, the shared part shrinks, the budget fails the check            | 4       |
| 8   | The whole path in three engines against the assembled API; keyboard and screen reader          | 3 to 6  |
| 9   | Security review; `launch.md`, `production.md` and the operator's guide                         | 8       |

4 and 7 do not wait for the session. The risk is in 2 and 3, so they come first; Safari's engine runs
in the checks from 3 on, not at the end.
