import { z } from '../zod';
import { Revision, withCommandMeta } from '../commands';
import { ErrorResponseSchema, openApiRegistry } from '../openapi';
import { PageRequestSchema, pageSchema } from '../pagination';
import { Instant } from '../time';
import { DateOnly, EmailDeliverySchema } from './identity';

/**
 * Identity: what an account agreed to, and requests to delete or copy a person's data
 * (migrations 0131-0133, SPK-IAM-001, §4.7, §4.14, §5 account deletion).
 *
 * - The privacy notice and the terms are the owner's documents. The API knows only their addresses
 *   and their version (settings); while they are not set nothing asks for an acceptance.
 * - A request to delete or copy data is its own record with its own states, not a support case. A
 *   manager reviews it, and only a system administrator carries a deletion out.
 */
export const AGREEMENT_DOCUMENTS = ['privacy', 'terms', 'guardian_statement'] as const;
export const AgreementDocumentSchema = z.enum(AGREEMENT_DOCUMENTS).openapi('AgreementDocument');
export type AgreementDocumentValue = z.infer<typeof AgreementDocumentSchema>;

/**
 * The line a parent ticks when they add a child: plain wording, not a legal text. Changing the
 * words means a new version, so the record always says which words were ticked.
 */
export const GUARDIAN_STATEMENT = {
  version: '1',
  text: "I am this child's parent or guardian",
} as const;

export const AccountAgreementSchema = z
  .object({
    id: z.uuid(),
    document: AgreementDocumentSchema,
    version: z.string(),
    /** For a parent's statement, the child it is about. */
    childPersonId: z.uuid().nullable(),
    acceptedAt: Instant,
  })
  .openapi('AccountAgreement');
export type AccountAgreement = z.infer<typeof AccountAgreementSchema>;

const DocumentLink = z.object({
  document: z.enum(['privacy', 'terms']),
  /** Where the document is published. */
  url: z.url(),
  /** Whether this account accepted the current version. */
  accepted: z.boolean(),
});

export const MyAgreementsSchema = z
  .object({
    /** The version in force; null while the documents are not set up. */
    version: z.string().nullable(),
    /** Only documents that are published; empty while their addresses are not set up. */
    documents: z.array(DocumentLink),
    /** The documents this account has not accepted in the version in force. */
    toAccept: z.array(z.enum(['privacy', 'terms'])),
    accepted: z.array(AccountAgreementSchema),
  })
  .openapi('MyAgreements');
export type MyAgreements = z.infer<typeof MyAgreementsSchema>;

export const AcceptAgreementsBody = z
  .object({
    accept: z
      .array(
        z.object({
          document: AgreementDocumentSchema,
          /** The version the person was shown; refused when another one is in force. */
          version: z.string().trim().min(1).max(60),
          childPersonId: z.uuid().optional(),
        }),
      )
      .min(1)
      .max(10),
    client: z.enum(['ios', 'android', 'web']),
  })
  .openapi('AcceptAgreementsRequest');
export type AcceptAgreementsInput = z.infer<typeof AcceptAgreementsBody>;

export const PrivacyRequestKindSchema = z.enum(['delete', 'export']).openapi('PrivacyRequestKind');
export const PrivacyRequestStatusSchema = z
  .enum(['received', 'in_progress', 'completed', 'declined', 'withdrawn'])
  .openapi('PrivacyRequestStatus');
export type PrivacyRequestStatusValue = z.infer<typeof PrivacyRequestStatusSchema>;

const PersonLine = z.object({ personId: z.uuid(), name: z.string() });

export const PrivacyRequestSchema = z
  .object({
    id: z.uuid(),
    kind: PrivacyRequestKindSchema,
    /** `account`: the person, their sign-in and the children only they look after. */
    scope: z.enum(['account', 'child']),
    status: PrivacyRequestStatusSchema,
    /** Who the request is about; empty for a sign-in without a record. */
    people: z.array(PersonLine),
    note: z.string().nullable(),
    requestedAt: Instant,
    /** The day it is answered by. */
    dueAt: Instant,
    closedAt: Instant.nullable(),
    /** What staff answered: why it was declined, or how the copy was handed over. */
    answer: z.string().nullable(),
    revision: Revision,
  })
  .openapi('PrivacyRequest');
export type PrivacyRequest = z.infer<typeof PrivacyRequestSchema>;

export const PrivacyOptionsSchema = z
  .object({
    /** A request is answered, and a deletion carried out, within this many days. */
    answeredWithinDays: z.number().int(),
    paymentsKeptYears: z.number().int(),
    formsKeptUntilAge: z.number().int(),
    /** The caller's children, and whether deleting the account deletes their records too. */
    children: z.array(
      PersonLine.extend({
        /** False when another parent or guardian also looks after the child. */
        deletedWithAccount: z.boolean(),
      }),
    ),
  })
  .openapi('PrivacyOptions');
export type PrivacyOptions = z.infer<typeof PrivacyOptionsSchema>;

export const MyPrivacyRequestsSchema = z
  .object({ requests: z.array(PrivacyRequestSchema), options: PrivacyOptionsSchema })
  .openapi('MyPrivacyRequests');
export type MyPrivacyRequests = z.infer<typeof MyPrivacyRequestsSchema>;

const Note = z.string().trim().min(1).max(1000);
const Reason = z.string().trim().min(1).max(2000);

export const AskPrivacyRequestBody = z
  .object({
    kind: PrivacyRequestKindSchema,
    /** Only this child; without it, the caller and the children only they look after. */
    childPersonId: z.uuid().optional(),
    note: Note.optional(),
  })
  .openapi('AskPrivacyRequest');
export type AskPrivacyRequestInput = z.infer<typeof AskPrivacyRequestBody>;

export const WithdrawPrivacyRequestBody = withCommandMeta({}).openapi(
  'WithdrawPrivacyRequestRequest',
);
export type WithdrawPrivacyRequestInput = z.infer<typeof WithdrawPrivacyRequestBody>;

// ---------------------------------------------------------------------------------------------
// Staff
// ---------------------------------------------------------------------------------------------
export const PrivacyRequestSummarySchema = PrivacyRequestSchema.omit({ note: true, answer: true })
  .extend({ source: z.enum(['app', 'staff']), requestedBy: PersonLine.nullable() })
  .openapi('PrivacyRequestSummary');
export type PrivacyRequestSummary = z.infer<typeof PrivacyRequestSummarySchema>;

export const ListPrivacyRequestsQuery = PageRequestSchema.extend({
  /** `open` (default): received and in progress, the earliest due first. `closed`: the rest. */
  state: z.enum(['open', 'closed']).optional(),
}).openapi('ListPrivacyRequestsQuery');
export type ListPrivacyRequestsInput = z.infer<typeof ListPrivacyRequestsQuery>;

export const PrivacyRequestDetailSchema = PrivacyRequestSchema.extend({
  source: z.enum(['app', 'staff']),
  requestedBy: PersonLine.nullable(),
  startedAt: Instant.nullable(),
  paymentsKeptUntil: DateOnly.nullable(),
  formsKeptUntil: DateOnly.nullable(),
  /** For an open deletion: what has to be settled before it can be carried out. */
  blockers: z.array(
    z.object({ code: z.string(), text: z.string(), person: PersonLine.nullable() }),
  ),
  /**
   * For an open request for a copy: the children whose data is not in it, because the person who
   * asked may not see them now (their access was paused by a review, or has ended).
   */
  leftOut: z.array(PersonLine),
}).openapi('PrivacyRequestDetail');
export type PrivacyRequestDetail = z.infer<typeof PrivacyRequestDetailSchema>;

export const RecordPrivacyRequestBody = AskPrivacyRequestBody.extend({
  /** The adult who asked, at the desk, by phone or by email. */
  personId: z.uuid(),
  /** How they asked and how staff knew it was them. */
  reason: Reason,
}).openapi('RecordPrivacyRequest');
export type RecordPrivacyRequestInput = z.infer<typeof RecordPrivacyRequestBody>;

export const StartPrivacyRequestBody = withCommandMeta({}).openapi('StartPrivacyRequestRequest');
export type StartPrivacyRequestInput = z.infer<typeof StartPrivacyRequestBody>;

export const AnswerPrivacyRequestBody = withCommandMeta({})
  .extend({ answer: Note })
  .openapi('AnswerPrivacyRequestRequest');
export type AnswerPrivacyRequestInput = z.infer<typeof AnswerPrivacyRequestBody>;

export const ErasePersonBody = withCommandMeta({})
  .extend({ reason: Reason })
  .openapi('ErasePersonRequest');
export type ErasePersonInput = z.infer<typeof ErasePersonBody>;

export const PersonErasedSchema = z
  .object({
    request: PrivacyRequestDetailSchema,
    /** Rows whose words were removed, by table. */
    removed: z.record(z.string(), z.number().int()),
    /**
     * The sign-ins to delete at the sign-in service, which this system does not control. Shown
     * once: a repeat of the same command does not answer them again.
     */
    signIns: z.array(z.object({ issuer: z.string(), subject: z.string() })),
    /** The email that tells the person it is done. */
    confirmation: EmailDeliverySchema,
  })
  .openapi('PersonErased');
export type PersonErased = z.infer<typeof PersonErasedSchema>;

export const PersonalDataCopySchema = z
  .object({
    requestId: z.uuid(),
    producedAt: Instant,
    people: z.array(PersonLine),
    sections: z.array(
      z.object({ title: z.string(), rows: z.array(z.record(z.string(), z.unknown())) }),
    ),
  })
  .openapi('PersonalDataCopy');
export type PersonalDataCopy = z.infer<typeof PersonalDataCopySchema>;

// ---------------------------------------------------------------------------------------------
// OpenAPI registration
// ---------------------------------------------------------------------------------------------
const IdParams = z.object({ id: z.uuid() });
const errorResponse = (description: string) => ({
  description,
  content: { 'application/json': { schema: ErrorResponseSchema } },
});

function register(input: {
  method: 'get' | 'post';
  path: string;
  summary: string;
  requirements: string;
  params?: z.ZodType;
  query?: z.ZodType;
  body?: z.ZodType;
  response: z.ZodType;
  status?: 200 | 201;
  idempotent?: boolean;
}): void {
  const status = input.status ?? (input.method === 'post' ? 201 : 200);
  openApiRegistry.registerPath({
    method: input.method,
    path: input.path,
    summary: input.summary,
    description: `Implements ${input.requirements}.${
      input.idempotent ? ' Requires an Idempotency-Key header (§4.9).' : ''
    }`,
    tags: ['Identity'],
    request: {
      ...(input.params ? { params: input.params as never } : {}),
      ...(input.query ? { query: input.query as never } : {}),
      ...(input.body ? { body: { content: { 'application/json': { schema: input.body } } } } : {}),
    },
    responses: {
      [status]: {
        description: 'Success',
        content: { 'application/json': { schema: input.response } },
      },
      400: errorResponse('Validation failed'),
      401: errorResponse('Authentication required'),
      403: errorResponse('Access denied'),
      404: errorResponse('Not found or not visible'),
      409: errorResponse('Conflict (stale revision, invalid transition, idempotency)'),
    },
  });
}

register({
  method: 'get',
  path: '/me/agreements',
  summary: 'The privacy notice and terms in force, and what this account has accepted',
  requirements: 'SPK-IAM-001, §4.14',
  response: MyAgreementsSchema,
});
register({
  method: 'post',
  path: '/me/agreements',
  summary:
    "Record that this account accepts the documents in force, or a parent's statement about a child",
  requirements: 'SPK-IAM-001, §4.7, §4.14',
  body: AcceptAgreementsBody,
  response: MyAgreementsSchema,
  idempotent: true,
});
register({
  method: 'get',
  path: '/me/privacy-requests',
  summary: "The caller's requests to delete or copy their data, and what is kept and for how long",
  requirements: '§4.14',
  response: MyPrivacyRequestsSchema,
});
register({
  method: 'post',
  path: '/me/privacy-requests',
  summary: "Ask for one's own account, or one child's record, to be deleted or copied",
  requirements: '§4.14',
  body: AskPrivacyRequestBody,
  response: PrivacyRequestSchema,
  idempotent: true,
});
register({
  method: 'post',
  path: '/me/privacy-requests/{id}/withdraw',
  summary: "Take back one's own request before it is finished",
  requirements: '§4.9, §4.14',
  params: IdParams,
  body: WithdrawPrivacyRequestBody,
  response: PrivacyRequestSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'get',
  path: '/privacy-requests',
  summary: 'Requests to delete or copy data, the earliest due first',
  requirements: '§4.14, SPK-UX-006',
  query: ListPrivacyRequestsQuery,
  response: pageSchema(PrivacyRequestSummarySchema),
});
register({
  method: 'post',
  path: '/privacy-requests',
  summary: 'Record a request that somebody made at the desk, by phone or by email',
  requirements: '§4.14',
  body: RecordPrivacyRequestBody,
  response: PrivacyRequestSummarySchema,
  idempotent: true,
});
register({
  method: 'get',
  path: '/privacy-requests/{id}',
  summary: 'One request, with what has to be settled before a deletion can be carried out',
  requirements: '§4.14',
  params: IdParams,
  response: PrivacyRequestDetailSchema,
});
register({
  method: 'get',
  path: '/privacy-requests/{id}/data',
  summary: "The copy of a person's data for a request that is being handled (audited)",
  requirements: '§4.14',
  params: IdParams,
  response: PersonalDataCopySchema,
});
register({
  method: 'post',
  path: '/privacy-requests/{id}/start',
  summary: 'Take a request on: it was read, and it is the right person asking',
  requirements: '§4.9, §4.14',
  params: IdParams,
  body: StartPrivacyRequestBody,
  response: PrivacyRequestDetailSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'post',
  path: '/privacy-requests/{id}/decline',
  summary: 'Decline a request with the answer the person reads',
  requirements: '§4.9, §4.14',
  params: IdParams,
  body: AnswerPrivacyRequestBody,
  response: PrivacyRequestDetailSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'post',
  path: '/privacy-requests/{id}/complete',
  summary: 'Record that the copy of the data was handed over',
  requirements: '§4.9, §4.14',
  params: IdParams,
  body: AnswerPrivacyRequestBody,
  response: PrivacyRequestDetailSchema,
  status: 200,
  idempotent: true,
});
register({
  method: 'post',
  path: '/privacy-requests/{id}/erase',
  summary:
    'Carry out a reviewed deletion: names, contacts and notes go; payments, signed waivers and incident reports stay',
  requirements: '§4.7, §4.9, §4.14',
  params: IdParams,
  body: ErasePersonBody,
  response: PersonErasedSchema,
  status: 200,
  idempotent: true,
});
