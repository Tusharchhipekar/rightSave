import { Router } from "express";
import {
  listContent,
  getContent,
  deleteContent,
  retryContent,
} from "../controllers/content.controller";

const ContentRouter: Router = Router();

ContentRouter.get("/", listContent);
ContentRouter.get("/:id", getContent);
ContentRouter.post("/:id/retry", retryContent);
ContentRouter.delete("/:id", deleteContent);

export default ContentRouter;