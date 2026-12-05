const { PAGE_SIZE } = require('../config/constants');

/**
 * Pagination is deliberately NOT client-controlled.
 * The page size is a fixed 20 everywhere; the client only moves between pages.
 */
function getPage(req) {
  return { page: Math.max(1, parseInt(req.query.page, 10) || 1) };
}

/**
 * Runs the count and the page query together.
 *
 * @param {object} options { page, sort, populate, select, lean }
 * @returns { items, total, page, limit } — the shape `paginated()` expects.
 */
async function paginateQuery(Model, filter = {}, options = {}) {
  const { page = 1, sort = { createdAt: -1 }, populate, select, lean = true } = options;
  const skip = (page - 1) * PAGE_SIZE;

  let query = Model.find(filter).sort(sort).skip(skip).limit(PAGE_SIZE);
  if (select) query = query.select(select);
  if (populate) query = query.populate(populate);
  if (lean) query = query.lean();

  const [items, total] = await Promise.all([query.exec(), Model.countDocuments(filter)]);
  return { items, total, page, limit: PAGE_SIZE };
}

module.exports = { getPage, paginateQuery };
