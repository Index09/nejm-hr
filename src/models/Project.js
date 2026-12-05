const { Schema, model } = require('mongoose');

/**
 * A site IS a project. Attendance is geofenced to it: `location` is the centre
 * and `radius` is the attendance range in metres — an app punch is only
 * accepted inside that circle.
 *
 * `locked = true` narrows the site further: only `allowedUsers` may punch there
 * (used for the head office).
 */
const projectSchema = new Schema(
  {
    code: { type: String, unique: true, index: true },      // PRJ-01
    name: { type: String, required: true, trim: true },     // short label used everywhere
    nameEn: { type: String, trim: true },
    fullName: { type: String, trim: true },                 // "مشروع برج الريان"
    area: { type: String, trim: true },                     // district / city
    description: String,

    location: {
      lat: { type: Number, required: true, min: -90, max: 90 },
      lng: { type: Number, required: true, min: -180, max: 180 },
    },

    /** Attendance range in metres around `location`. */
    radius: { type: Number, required: true, default: 150, min: 20, max: 5000 },

    /** When true only `allowedUsers` can record attendance here. */
    locked: { type: Boolean, default: false },
    allowedUsers: [{ type: Schema.Types.ObjectId, ref: 'User' }],

    manager: { type: Schema.Types.ObjectId, ref: 'User' },
    startDate: Date,
    endDate: Date,
    active: { type: Boolean, default: true, index: true },
  },
  { timestamps: true, versionKey: false, toJSON: { virtuals: true }, toObject: { virtuals: true } }
);

projectSchema.index({ name: 'text', nameEn: 'text', fullName: 'text', area: 'text' });

module.exports = model('Project', projectSchema);
