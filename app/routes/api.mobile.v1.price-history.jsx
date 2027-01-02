import db from "../db.server.js";
import { customerShop } from "../services/customerApi.server.js";
import { mobilePriceHistory } from "../services/priceTimeline.server.js";

export const loader = ({ request }) => mobilePriceHistory(request, db, customerShop);
