import { HANDLER_METADATA } from '@/workers/workers.constants.js'
import {
	type HandlerConstructor,
	handlerMetadataRegistry,
	handlerRegistry,
} from '@/workers/workers.decorator.js'

/** Returns all classes registered with {@link Handler}. */
export function getHandlers() {
	return Array.from(handlerRegistry)
}

/** Returns the {@link HandlerMetadata} for a handler class. */
export function getHandlerMetadata(target: HandlerConstructor) {
	return handlerMetadataRegistry.get(target)
}

/** Checks whether a class is a registered handler. */
export function isHandler(target: unknown) {
	return Reflect.getMetadata(HANDLER_METADATA, target as object) === true
}
