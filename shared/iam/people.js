/**
 * People in IACMS responses. IAM owns accounts; IACMS keeps a directory copy (`identity_projection`: names and email
 * per person and agency). Records store only the IAM subject (`assignedTo`, `createdBy`, `actorId`, …); this module
 * fills the matching person object (`assignee`, `creator`, `actor`, …) that responses carried when IACMS joined its
 * own users table.
 *
 *   app.use(peopleInResponses(prisma));                    // every JSON response of the service
 *   const rows = await attachPeople(prisma, rows);         // server code that reads row.actor itself
 *
 * A subject without a directory row (a partner machine `c_…`, someone not synced yet) gets
 * `{ id, firstName: null, lastName: null, email: null, username: null }`.
 */

/** id field → person field */
export const PERSON_FIELDS = Object.freeze({
  assignedTo: 'assignee',
  assignedBy: 'assigner',
  createdBy: 'creator',
  actorId: 'actor',
  referredBy: 'referrer',
  acceptedBy: 'accepter',
  rejectedBy: 'rejecter',
  uploadedBy: 'uploader',
  senderId: 'sender',
});

const MAX_DEPTH = 8;
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !Buffer.isBuffer(v);

function walk(value, visit, depth = 0) {
  if (depth > MAX_DEPTH || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const v of value) walk(v, visit, depth + 1);
    return;
  }
  if (!isPlainObject(value)) return;
  visit(value);
  for (const v of Object.values(value)) walk(v, visit, depth + 1);
}

const emptyPerson = (id) => ({ id, firstName: null, lastName: null, email: null, username: null });

/** Fills person objects in `data` (objects and arrays, nested). Returns `data`. Existing person fields are kept. */
export async function attachPeople(prisma, data, { fields = PERSON_FIELDS } = {}) {
  const ids = new Set();
  walk(data, (obj) => {
    for (const [idField, personField] of Object.entries(fields)) {
      if (typeof obj[idField] === 'string' && obj[personField] === undefined) ids.add(obj[idField]);
    }
  });
  if (!ids.size) return data;
  const uuidLike = [...ids].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  const rows = uuidLike.length
    ? await prisma.identityProjection.findMany({
      where: { subjectId: { in: uuidLike } },
      select: { subjectId: true, email: true, username: true, firstName: true, lastName: true, isActive: true, deletedAt: true },
      orderBy: { projectedAt: 'desc' },
    })
    : [];
  const people = new Map();
  for (const r of rows) {
    if (!people.has(r.subjectId)) {
      people.set(r.subjectId, { id: r.subjectId, firstName: r.firstName, lastName: r.lastName, email: r.email, username: r.username });
    }
  }
  walk(data, (obj) => {
    for (const [idField, personField] of Object.entries(fields)) {
      const id = obj[idField];
      if (typeof id === 'string' && obj[personField] === undefined) obj[personField] = people.get(id) ?? emptyPerson(id);
    }
  });
  return data;
}

/** Express middleware: `res.json` bodies get their person objects before they are sent. */
export function peopleInResponses(prisma, options) {
  return function iamPeopleInResponses(_req, res, next) {
    const send = res.json.bind(res);
    res.json = (body) => {
      attachPeople(prisma, body, options).then(send, () => send(body));
      return res;
    };
    next();
  };
}
