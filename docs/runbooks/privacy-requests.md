# Requests to delete an account or copy a person's data

How staff handle what a family asks in the app under **You, Privacy**, at the desk, by phone or by
email (§4.13, §4.14, SPK-IAM-001). The store rules behind it are in
[`app-release.md`](app-release.md), "Privacy and account deletion, in both stores".

Status legend: **Verified** = implemented and tested in this repository today. **Proposed** = a default
of this repository, waiting for approval. **Pending decision** = needs an answer from the operator or
privacy owner (DEC-059, DEC-060).

## 1. What is decided and what is not

| Statement                                                                                                                    | Status                                                    |
| ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| A request is recorded, answered by a person and shown to the family with its status. Nothing is ever deleted by itself.      | **Verified** (`identity/__tests__/privacy-requests.spec`) |
| Staff answer within 30 days (`IDENTITY_PRIVACY_REQUEST_DAYS`).                                                               | **Proposed**                                              |
| Payment records stay 7 years after a deletion (`IDENTITY_PAYMENT_RECORDS_KEPT_YEARS`).                                       | **Proposed**                                              |
| Signed waivers and injury reports stay until the child is 21 (`IDENTITY_FORMS_KEPT_UNTIL_AGE`), and never less than 7 years. | **Proposed**                                              |
| The words of the privacy notice and the terms, the legal business name, and the address people write to about privacy.       | **Pending decision**                                      |
| Who, by name, handles requests, and how a person who asks by phone or email proves who they are.                             | **Pending decision**                                      |

The three periods are settings of the API. A change applies to later requests; the dates of a finished
one stay as they were told to the family.

## 2. Who does what

| Step                                              | Who                                                                        |
| ------------------------------------------------- | -------------------------------------------------------------------------- |
| Ask, read the status, take the request back       | The person, in the app                                                     |
| Write down a request made at the desk or by phone | Front desk, customer support, general manager, system administrator        |
| Start, decline, make the copy, finish a copy      | General manager, system administrator                                      |
| Delete the data                                   | System administrator only, after a manager or administrator has started it |

A new request is an item on the general manager's Today. A deletion that has been started and not
carried out is an item on the system administrator's Today, with the date it is due.

At the desk, open the record of the **adult** who asks: the request is theirs. A request about one child
is written down on the parent's or guardian's record, where the child can be chosen by name. The desk is
not told what stands in the way of a deletion; the person who handles the request sees it.

## 3. A copy of their data

1. Open the request (staff site: **Privacy requests**) and press **Start**.
2. Check that the request is from the person. A request made in the app came from their own sign-in.
   For one made at the desk, by phone or by email, follow the approved check (section 1).
3. If the page lists children **left out of the copy**, the person who asked may not see them now: an
   access review paused it, or their access has ended. Their data is not in the file. Settle the review
   first if the copy has to hold them, and do not tell the person more than the review allows.
4. Press **Download the copy**. It is one file with what the person could read themselves: their details
   and the children's, registrations, payments, waivers, notices, their own messages and questions, and
   the coaching notes that were published to them. Each download is recorded.
5. Give it to them in person or in a way only they can open. Do not send it to an address they have not
   verified.
6. Write the answer the family will read ("Handed over at the desk on March 3") and press **Finish**.
   Delete your own copy of the file. The answer is also emailed to them, if an address is known and
   email sending is set up; it is not the copy.

**Not in the file** (**Verified**, `journeys/privacy-copy.spec`): injury reports, notes staff keep for
themselves, coaching notes that were never published, support cases staff opened, and what another
parent or guardian of the same child wrote. If the family asks for one of these, a manager decides and
answers it separately. What the law says they must be given is a **pending decision** for the privacy
owner.

## 4. A deletion

1. Open the request and press **Start**. The people are listed: the person, and the children nobody else
   looks after. A child another parent or guardian looks after stays with them. A request about one child
   deletes the child's record only: the parent's account, address and sign-in stay.
2. Settle what the page says has to be settled first. The deletion is refused until the list is empty:

   | What it says                                       | What to do                                                                      |
   | -------------------------------------------------- | ------------------------------------------------------------------------------- |
   | Money is owed; a payment plan is running           | Collect it, cancel it or write it off                                           |
   | A payment or a refund has no final answer          | Wait for it, or finish the reconciliation                                       |
   | A bank is still deciding about a card payment      | Answer it on the payment provider's site and wait for the decision              |
   | They have credit left                              | Pay it back, or revoke it if they agree in writing                              |
   | What goes back for a canceled place is not decided | Finance settles that item on Today: afterwards nobody can reach the family      |
   | Registered, on a waitlist, applied, booked, rented | Cancel it as the family wants; the refund rules are the usual ones              |
   | On a roster, or captain or manager of a team       | Take them off, or give the team to someone else                                 |
   | Checked in                                         | Check them out                                                                  |
   | An access review or a support case is open         | Close it. A disagreement between parents is never settled by a deletion         |
   | Has a staff role                                   | End the staff role                                                              |
   | Another parent looks after the child               | Decline, or settle it with both parents                                         |
   | A child would be left without a parent or guardian | Ask the family for a new request that covers the child                          |
   | Is an emergency contact on another child's record  | Ask that family who to phone instead, and change the list on the child's record |

3. A system administrator presses **Delete for good** and types a reason. This cannot be undone.
4. The page then shows the **sign-ins to remove**, once. Remove each of them at the sign-in service by
   hand (find the user by the subject shown). This system no longer accepts that sign-in, and a new
   sign-in with the same email starts as a new person.
5. The family is told by email that it is done and what is kept until when, if an address was known and
   email sending is set up. If the page says no email was sent, tell them yourself.

If the connection breaks after pressing **Delete for good**, open the request again. "Done" means it
was carried out. The sign-ins are not shown a second time: look for the person at the sign-in service by
the email they used.

### What goes and what stays (**Verified**, `journeys/privacy-erasure.spec`)

- **Gone everywhere:** names, birth dates, emails, phone numbers, a child's emergency contacts, care notes, messages written by or to
  the family, notifications and the ones still waiting to be sent, code emails, calendar links, phones
  registered for notifications, stored cards, sign-ins, names typed by staff into reasons and notes, and
  names in search columns, records of changes and stored answers. The person's record stays as "Removed person" so
  that rosters, results and money still add up.
- **Kept, without a name:** payments, refunds, receipts and the ledger; the totals do not change. A removed
  card's kind, last four digits and expiry stay with them; the card itself cannot be charged any more.
- **Kept as a fingerprint:** an email address that came back or whose owner reported our email as spam. It is kept so
  that nothing is written to it again, as a code that cannot be read back, without a name. Somebody who guesses the
  address could confirm it. Whether it stays is a **pending decision** (DEC-060).
- **Kept as they were signed or written:** waivers and injury reports. They hold the name typed when
  signing. Nothing erases them when their date passes: that needs its own reviewed step, which is not
  built.
- **Not reached by this command:** backups (they age out by their own schedule, see
  [`recovery.md`](recovery.md)), exports and copies people downloaded, emails already delivered, and
  whatever the providers of sign-in, payments, email and notifications keep. After a backup is restored,
  carry out again every deletion finished since that backup was made: the finished requests are the list.

## 5. If something goes wrong

| What you see                                       | Why, and what to do                                                                                       |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| "Settle first" with a list                         | Section 4 step 2. Nothing was deleted                                                                     |
| "Somebody is working with these records right now" | Another change held one of the records for more than 10 seconds. Nothing was deleted. Try at a quiet time |
| The family asks where their request is             | It shows its status in the app under You, Privacy, and the date by which it is answered                   |
| The family changed its mind                        | They press "Take back my request", or you decline it and say why. After the deletion there is no way back |
