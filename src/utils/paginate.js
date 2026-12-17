const { PAGE_SIZE } = require('../config/constants');

/**
 * Pagination is deliberately NOT client-controlled.
 * The page size is 20 unless the ROUTE asks for another — the sites list
 * takes 50, because there are few of them and a supervisor wants the whole
 * yard on one screen. It is still the server that decides: `?limit=` from
 * a client is ignored, so nobody can ask for 10,000 rows.
 */
function getPage(req) {
  return { page: Math.max(1, parseInt(req.query.page, 10) || 1) };
}

/**
 * Runs the count and the page query together.
 *
 * @param {object} options { page, sort, populate, select, lean, limit }
 * @returns { items, total, page, limit } — the shape `paginated()` expects.
 */
async function paginateQuery(Model, filter = {}, options = {}) {
  const {
    page = 1, sort = { createdAt: -1 }, populate, select, lean = true,
    limit = PAGE_SIZE,
  } = options;
  const skip = (page - 1) * limit;

  let query = Model.find(filter).sort(sort).skip(skip).limit(limit);
  if (select) query = query.select(select);
  if (populate) query = query.populate(populate);
  if (lean) query = query.lean();

  const [items, total] = await Promise.all([query.exec(), Model.countDocuments(filter)]);
  return { items, total, page, limit };
}

module.exports = { getPage, paginateQuery };
