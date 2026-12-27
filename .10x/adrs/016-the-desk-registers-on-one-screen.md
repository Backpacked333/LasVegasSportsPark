# ADR-016: The desk registers a family on one screen, with one new read

**Status:** Proposed (within the direction the product owner approved with the specification on
2026-12-27)
**Date:** 2026-12-27
**Feature:** open-the-door (M3)
**Author:** Architect and staff engineer

Nothing described as a decision here is built. **Verified** marks what was read in the code on `64c093af`.

## Context

A child the park already knows takes eleven actions to reach the basket (specification, section 4.1). The
reasons, as the code stands (**Verified**, `AssistedRegistrationScreen.tsx`):

- The basket is made first, for an adult found by typing and pressing Search; the child is searched for again.
- What a class accepts and whether the child fits is asked for one class at a time
  (`GET /v1/offerings/{id}/registration-options`), so the screen cannot list what is open to a child.
- Staff choose a "registration intent", a word of ours.
- Holding the places and asking for the price are two more buttons before any money can be taken.

What helps: an open basket can be priced (`quotableLines`); the staff site already draws QR codes
(`ui/QrCode.tsx`); a scanned pass already names the people of a household (`POST /v1/passes/scan`); a front
desk role may read a household and its members.

## Decision

1. **One new read, no new command:** `GET /v1/desk/registration-options` with a facility, one to eight
   people, a search word and a page. For each class whose registration is open there: name, dates, its next
   session, places left, price, whether something must be chosen (a tier, days, a size), and for each person
   and possible kind of registration the same eligibility result the command gives. Owned by enrollment, for
   holders of `enrollment.manage_basket` at that facility. A person who already has the place is told so.
2. **The rules stay where they are.** The read calls the evaluator the commands call. It holds nothing and
   promises nothing: adding, holding and paying check everything again.
3. **The basket is made when the first class is tapped,** not when the family is chosen. Looking leaves no
   empty baskets behind.
4. **Places are held when staff choose how the family pays,** and not before. A held basket takes no further
   class (**Verified**), and a hold runs out after minutes. Until then the total comes from pricing the open
   basket.
5. **The new screen takes the address of the old one.** The old one stays at an address of its own, linked
   from the new, until two people who work the desk agree. Every basket opens on the new screen once it can
   show every state the old one shows; its tests are the list.

## Alternatives Considered

| Alternative                                       | Pros                      | Cons                                                                     | Why Not                                |
| ------------------------------------------------- | ------------------------- | ------------------------------------------------------------------------ | -------------------------------------- |
| Ask per class from the screen, as today           | No API change             | One request for each class, again for each family                        | Slow where speed is the point          |
| Decide on the screen from age and dates           | One request               | A second copy of the rules, and wrong for waivers, members and approvals | The rules belong to the API (§4.2)     |
| One command: "register this child for this class" | Fewest requests           | A second way to register beside the one customers use                    | SPK-REG-009 asks for the same commands |
| Hold the place as soon as a class is tapped       | The place is safe earlier | Ends the basket for further classes; it runs out while people talk       | Does not fit how baskets work          |
| Rework the old screen in place                    | One screen at any time    | No way back on the first busy Saturday                                   | The specification asks to keep it      |

## Consequences

### Positive

- Four actions for a known child: type, choose the family, tap the child, tap the class.
- A desk and a family's phone cannot disagree about who may join: one evaluator answers both.

### Negative

- Two screens for the same work until the old one goes.
- The new read does the work of many: it is measured with 60 classes and six people before the screen uses it.

### Risks

| Risk                                                   | What is done                                                                                |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| The first page holds nothing that fits the child       | The screen reads on until ten classes fit or none is left, and says that it is looking      |
| A place goes between looking and tapping               | The command refuses, as today; the list is read again and says so                           |
| Searching while typing asks too much or shows too much | From two letters, after a pause; names only, as today; the word is in no address and no log |
| A second payment after no answer                       | The same request handling as today; its tests move over first                               |

## Dependencies

- The code for a missing waiver needs the browser app or the phone app. Until `CUSTOMER_WEB=on` the screen says
  what is missing and how to sign, as today.
- No table, no migration and no new package.
