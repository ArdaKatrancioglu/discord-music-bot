const { cosineSimilarity } = require('./embeddings');

// The graph is directed: every track points to its own nearest neighbors, whether or not they
// point back. So each track has the same number of outgoing edges and autoplay has no dead ends.

const closerFirst = (a, b) => b.similarity - a.similarity || a.id - b.id;

// Inserts into a list ordered by similarity that holds at most `limit` neighbors.
function offer(list, neighbor, limit) {
  if (list.length >= limit && closerFirst(neighbor, list.at(-1)) >= 0) return false;
  let position = list.length;
  while (position > 0 && closerFirst(neighbor, list[position - 1]) < 0) position--;
  list.splice(position, 0, neighbor);
  if (list.length > limit) list.pop();
  return true;
}

// vectors: Map of track id -> normalized embedding.
function nearestNeighbors(vectors, id, limit) {
  const vector = vectors.get(id);
  const neighbors = [];
  for (const [otherId, other] of vectors) {
    if (otherId === id) continue;
    offer(neighbors, { id: otherId, similarity: cosineSimilarity(vector, other) }, limit);
  }
  return neighbors;
}

// Returns the neighbor lists that have to be replaced to make the graph exact again. It finds out
// what is missing by itself, so it also completes interrupted updates:
//   - a track without neighbors is new; it gets a full list and is offered to all other tracks
//   - a list of the wrong length lost a neighbor, or the neighbor count was reconfigured
//   - a list whose track or neighbor has no current embedding is outdated
// Every other list can only be affected by the new tracks.
function planGraphUpdate(vectors, edges, neighborCount) {
  const expected = Math.min(neighborCount, Math.max(0, vectors.size - 1));
  const changes = new Map();
  for (const [id, list] of edges) if (!vectors.has(id) && list.length) changes.set(id, []);

  const added = [...vectors.keys()].filter((id) => !edges.get(id)?.length);
  for (const [id, vector] of vectors) {
    const current = edges.get(id) || [];
    if (current.length !== expected || current.some((neighbor) => !vectors.has(neighbor.id))) {
      changes.set(id, nearestNeighbors(vectors, id, expected));
      continue;
    }
    if (!expected) continue;
    const list = [...current];
    let changed = false;
    for (const addedId of added) {
      const similarity = cosineSimilarity(vector, vectors.get(addedId));
      changed = offer(list, { id: addedId, similarity }, expected) || changed;
    }
    if (changed) changes.set(id, list);
  }
  return changes;
}

module.exports = { nearestNeighbors, planGraphUpdate };
