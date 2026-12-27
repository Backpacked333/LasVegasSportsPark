# Engineering manager: open-the-door

M1, in order:

1. Merge pull request 36. **Done.**
2. **Done.** Faster checks (ADR-011): workflow, gate script, its test, the deploy workflow's list, documents.
3. **Done.** Dependency updates, one group at a time on the fast checks: workflow actions, the grouped minor
   updates, the major test tools, `react-router`. Close the single Expo 58 updates.
4. **Done.** Look through pull request 2 for anything not carried over, then close it.

The plan of M3 is at the end.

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

## M3, the desk (ADR-016)

One pull request each, merged when green. The old screen stays until the end.

| #   | Part                                                                                                      | Needs   |
| --- | --------------------------------------------------------------------------------------------------------- | ------- |
| 1   | ADR-016 and this plan                                                                                     | nothing |
| 2   | API: `GET /v1/desk/registration-options`, measured with 60 classes and six people                         | 1       |
| 3   | Screen: family (search while typing, a scanned pass, members with age), new family and new child in place | 1       |
| 4   | Screen: classes for the child, choices in place, the basket with its total                                | 2, 3    |
| 5   | Screen: payment, reserve and pay later, and every state a basket can be in; it takes the old address      | 4       |
| 6   | A missing waiver: a code for the parent's phone, and the screen notices                                   | 5       |
| 7   | Register: "Point of sale" opens the sale or asks for the opening float                                    | nothing |
| 8   | Reports: open with the last full week; the definitions folded                                             | nothing |
| 9   | The four actions counted in a real browser, the reviews, and a page for the two people who try it         | 5 to 8  |

The risk is in 5: it replaces the screen that takes money. 7 and 8 wait for nobody and can fill gaps.
"Done" also needs two people who work the desk (the owner arranges it); the old screen goes after that.
