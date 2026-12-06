import type { Types } from "mongoose";
import mongoose, { Schema } from "mongoose";

/* eslint-disable @typescript-eslint/consistent-type-definitions */
/** Landings, CPUE or RPUE of one gear fishing one habitat in a district and month (coasts >= 4.30.0). */
export type THabitatSummary = {
  _id: Types.ObjectId;
  gaul_2_name: string;
  date: Date;
  habitat: string;
  gear?: string;
  indicator: string;
  value?: number;
};

const habitatSummarySchema = new Schema<THabitatSummary>(
  {
    gaul_2_name: { type: String, required: true },
    date: { type: Date, required: true },
    habitat: { type: String, required: true },
    gear: String,
    indicator: { type: String, required: true },
    value: Number,
  },
  { collection: "habitat_summaries" },
);

habitatSummarySchema.index({ gaul_2_name: 1, date: -1 });

export const HabitatSummaryModel =
  (mongoose.models.HabitatSummary as mongoose.Model<THabitatSummary>) ??
  mongoose.model<THabitatSummary>("HabitatSummary", habitatSummarySchema);
