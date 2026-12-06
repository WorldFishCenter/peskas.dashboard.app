import type { Types } from "mongoose";
import mongoose, { Schema } from "mongoose";

/* eslint-disable @typescript-eslint/consistent-type-definitions */
/** Recorded catch of one taxon from one habitat in a district and month, and the trips that landed it (coasts >= 4.30.0). */
export type THabitatTaxaSummary = {
  _id: Types.ObjectId;
  gaul_2_name: string;
  date: Date;
  habitat: string;
  catch_taxon: string;
  catch_kg: number;
  n_trips: number;
};

const habitatTaxaSummarySchema = new Schema<THabitatTaxaSummary>(
  {
    gaul_2_name: { type: String, required: true },
    date: { type: Date, required: true },
    habitat: { type: String, required: true },
    catch_taxon: { type: String, required: true },
    catch_kg: { type: Number, required: true },
    n_trips: { type: Number, required: true },
  },
  { collection: "habitat_taxa_summaries" },
);

habitatTaxaSummarySchema.index({ gaul_2_name: 1, date: -1 });

export const HabitatTaxaSummaryModel =
  (mongoose.models.HabitatTaxaSummary as mongoose.Model<THabitatTaxaSummary>) ??
  mongoose.model<THabitatTaxaSummary>("HabitatTaxaSummary", habitatTaxaSummarySchema);
