import * as path from "path";
import * as fs from "fs";
import { Job, Worker } from "bullmq";
import { queueConnectionConfig } from "./queue.service";
import logger from "../utils/logger.util";

// The handler class that is instantiated for each queue, with this handler,
// it runs the worker when the worker server has started.
class WorkersHandler {
	_worker: Worker;
	_queueName: string;

	constructor(_queueName: string) {
		this._queueName = _queueName;
		this._worker = new Worker(
			this._queueName,
			async (job) => {
				return this.process(job);
			},
			queueConnectionConfig
		);

		this._worker.on("completed", (job) => this.onCompleted(job));

		this._worker.on("failed", (job, error) => this.onFailed(job, error));
	}

	// Never log the job itself: job.data can hold secrets (sendOTPEmail
	// carries the raw code). Name and id are enough to find it in Bull Board.
	onCompleted(job: Job) {
		logger.info(
			{ queue: this._queueName, job: job?.name, id: job?.id },
			"JOB-WORKER-COMPLETED"
		);
	}

	onFailed(job: Job | undefined, error: Error) {
		logger.error(
			{ queue: this._queueName, job: job?.name, id: job?.id, error },
			"JOB-WORKER-ERROR"
		);
	}

	async process(job: Job) {
		logger.log(`JOB-WORKER-PROCESSED-COMPLETED-${job?.id}`);
		try {
			const handlersFilePath = `${__dirname}${path.sep}workers`;
			const handlers = fs.readdirSync(handlersFilePath);
			if (!handlers.includes(`${job.data.worker}.worker.js`)) {
				throw new Error("Sorry invalid worker");
			}
			const imported =
				await require(`${handlersFilePath}${path.sep}${job.data.worker}.worker.js`);
			if (job.data.worker && imported) {
				return imported(job.data);
			} else {
				throw new Error("Invalid worker sent");
			}
		} catch (error) {
			// Error objects serialise to {} here, so pull the useful parts out.
			const err = error as Error;
			logger.error(
				{ queue: this._queueName, job: job?.name, id: job?.id, message: err?.message, stack: err?.stack },
				"JOB-WORKER-PROCESSED-ERROR"
			);
			// Rethrow so BullMQ marks the job failed (visible in Bull Board, and
			// retried if the job has attempts) instead of "completed".
			throw error;
		}
	}
}

export default WorkersHandler;
