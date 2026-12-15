export default {
  prismaModel: 'assignment',
  selectableFields: [
    'id', 'assignmentType', 'notes', 'assignedAt', 'unassignedAt', 'isActive'
  ],
  filterableFields: {
    isActive: { operators: ['eq'] },
    assignedAt: { operators: ['gte', 'lte'] },
  },
  relations: {
    case: { prismaRelation: 'case', selectableFields: ['caseNumber', 'title'] },
    assignee: { person: 'assignedTo', selectableFields: ['firstName', 'lastName', 'email'] },
    assigner: { person: 'assignedBy', selectableFields: ['firstName', 'lastName'] },
  },
};
