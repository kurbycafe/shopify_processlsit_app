import prisma from "../db.server.js";
import { graphql } from "../services/customerData.server.js";
import { createStaffHandler } from "../services/staffApi.server.js";

export const loader = createStaffHandler({ db: prisma, graphql });
export const action = loader;
