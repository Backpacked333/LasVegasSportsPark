/**
 * SCR-S-49 Open a support case (SPK-SUPPORT-002). Category is required (validation failure:
 * "category missing"), the subject person comes from the person record when opened from there,
 * the facility is the one selected in the dashboard, and a related record is a reference only: it is
 * chosen by what it is, and its web address is pasted. Words on this page are the desk's (SPK-UX-010);
 * the codes the API takes (queue, record type) go into the request only.
 * The command carries an idempotency key per unchanged input; the form keeps its input on
 * failure and opens the new case on success.
 */
import { codeLabel } from '../../ui/codes';
import { useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useApiCommand } from '../../api/useApiCommand';
import { PersonReferenceField, referenceError } from '../../features/people/PersonReferenceField';
import { useApp } from '../../providers/AppProviders';
import { Button } from '../../ui/Button';
import { CommandError, fieldErrorsOf } from '../../ui/CommandFeedback';
import { SelectField, TextAreaField, TextField } from '../../ui/FormFields';
import { isUuid } from '../../ui/RecordRef';
import { useFacilityDirectory } from '../today/useFacilityDirectory';
import {
  CASES_KEY,
  CASE_CATEGORIES,
  CASE_PRIORITIES,
  CASE_RECORD_TYPES,
  referenceInAddress,
  teamOptions,
  type CaseCategory,
  type CasePriority,
} from './support';

import { PageHeader } from '../../ui/Page';
export function OpenCaseScreen() {
  const { online, facilityId } = useApp();
  const facilities = useFacilityDirectory();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const initialSubject = params.get('subject') ?? '';
  const [category, setCategory] = useState('');
  const [priority, setPriority] = useState<string>('normal');
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [subject, setSubject] = useState(isUuid(initialSubject) ? initialSubject : '');
  const [queue, setQueue] = useState('');
  const [relatedType, setRelatedType] = useState('');
  const [relatedAddress, setRelatedAddress] = useState('');
  const [errors, setErrors] = useState<Record<string, string>>({});
  const open = useApiCommand('post', '/cases', { invalidate: [CASES_KEY] });
  const apiErrors = fieldErrorsOf(open.error);

  const submit = () => {
    const problems: Record<string, string> = {};
    if (!category) problems['category'] = 'Choose a category.';
    if (!title.trim()) problems['title'] = 'Give the case a title.';
    if (referenceError(subject, false)) {
      problems['subject'] = 'Choose the customer with “Find by name”, or leave this empty.';
    }
    const relatedId = referenceInAddress(relatedType, relatedAddress);
    if (relatedType && !relatedId) {
      problems['relatedAddress'] = relatedAddress.trim()
        ? 'This is the address of another page. Open the page of what you chose above and copy its address.'
        : 'Paste the web address of its page.';
    } else if (!relatedType && relatedAddress.trim()) {
      problems['relatedType'] = 'Choose what the address is of.';
    }
    setErrors(problems);
    if (Object.keys(problems).length > 0) return;
    void open
      .submit({
        body: {
          category: category as CaseCategory,
          priority: priority as CasePriority,
          title: title.trim(),
          ...(description.trim() ? { description: description.trim() } : {}),
          ...(subject.trim() ? { subjectPersonId: subject.trim().toLowerCase() } : {}),
          ...(facilityId ? { facilityId } : {}),
          ...(queue ? { ownerQueue: queue } : {}),
          relatedRecords: relatedType && relatedId ? [{ type: relatedType, id: relatedId }] : [],
        },
      })
      .then((created) => navigate(`/support/cases/${created.id}`))
      .catch(() => undefined);
  };

  return (
    <section aria-labelledby="open-case-title" className="ia-screen">
      <PageHeader eyebrow="Support" title="Open a support case" titleId="open-case-title" />
      <p>
        <Link to="/support/cases">Back to support cases</Link>
      </p>
      <form
        noValidate
        className="form"
        aria-label="Open a support case"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <SelectField
          label="Category"
          required
          placeholder="Choose a category"
          options={CASE_CATEGORIES.map((c) => ({ value: c, label: codeLabel(c) }))}
          value={category}
          onChange={setCategory}
          error={errors['category'] ?? apiErrors['category']}
        />
        <SelectField
          label="Priority"
          hint="Leave it at normal unless it cannot wait."
          options={CASE_PRIORITIES.map((p) => ({ value: p, label: codeLabel(p) }))}
          value={priority}
          onChange={setPriority}
        />
        <TextField
          label="Title"
          required
          value={title}
          onChange={setTitle}
          error={errors['title'] ?? apiErrors['title']}
        />
        <TextAreaField
          label="Description"
          value={description}
          onChange={setDescription}
          maxLength={5000}
        />
        <PersonReferenceField
          byName
          label="Customer"
          hint="Optional. Opened from the page of a person, this is filled in."
          value={subject}
          onChange={setSubject}
          error={errors['subject'] ?? apiErrors['subjectPersonId']}
        />
        <p className="caption">
          Facility: {facilityId ? facilities.name(facilityId) : 'all facilities'}. Change it with
          the facility switcher.
        </p>
        <SelectField
          label="Team that works on it"
          hint="Optional. Only the front desk, support operators and general managers can open a case."
          placeholder="Decide later"
          options={teamOptions()}
          value={queue}
          onChange={setQueue}
          error={apiErrors['ownerQueue']}
        />
        <SelectField
          label="What it is about"
          hint="Optional, when it is about one registration, payment, rental or game."
          placeholder="Nothing in particular"
          options={CASE_RECORD_TYPES}
          value={relatedType}
          onChange={setRelatedType}
          error={errors['relatedType']}
        />
        {relatedType || relatedAddress ? (
          <TextField
            label="Web address of its page"
            hint="Open its page, then copy the address from the top of the browser."
            value={relatedAddress}
            onChange={setRelatedAddress}
            error={errors['relatedAddress']}
          />
        ) : null}
        <Button type="submit" busy={open.isProcessing} disabled={!online}>
          Open case
        </Button>
      </form>
      {!online ? <p className="caption">Opening a case needs a connection.</p> : null}
      <CommandError error={open.error} onRetry={submit} />
    </section>
  );
}
