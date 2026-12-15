#import <Foundation/Foundation.h>
#import <Vision/Vision.h>
#import <AppKit/AppKit.h>

static void emitJSON(NSDictionary *object) {
    NSError *error = nil;
    NSData *data = [NSJSONSerialization dataWithJSONObject:object options:0 error:&error];
    if (data) {
        fwrite(data.bytes, 1, data.length, stdout);
        fputc('\n', stdout);
    }
}

int main(int argc, char **argv) {
    @autoreleasepool {
        if (argc != 2) {
            emitJSON(@{ @"ok": @NO, @"code": @"IMAGE_ARGUMENT_REQUIRED", @"message": @"image path required" });
            return 2;
        }
        NSString *path = [NSString stringWithUTF8String:argv[1]];
        NSImage *image = [[NSImage alloc] initWithContentsOfFile:path];
        CGImageRef cgImage = [image CGImageForProposedRect:NULL context:NULL hints:NULL];
        if (!cgImage) {
            emitJSON(@{ @"ok": @NO, @"code": @"IMAGE_OPEN_FAILED", @"message": @"unable to decode image" });
            return 2;
        }
        VNRecognizeTextRequest *request = [[VNRecognizeTextRequest alloc] init];
        request.recognitionLevel = VNRequestTextRecognitionLevelAccurate;
        request.usesLanguageCorrection = NO;
        request.recognitionLanguages = @[@"en-US"];
        VNImageRequestHandler *handler = [[VNImageRequestHandler alloc] initWithCGImage:cgImage options:@{}];
        NSError *error = nil;
        BOOL ok = [handler performRequests:@[request] error:&error];
        if (!ok) {
            emitJSON(@{ @"ok": @NO, @"code": @"VISION_OCR_FAILED", @"message": error.localizedDescription ?: @"Vision OCR failed" });
            return 3;
        }
        NSMutableArray *lines = [NSMutableArray array];
        for (VNRecognizedTextObservation *observation in request.results) {
            VNRecognizedText *candidate = [[observation topCandidates:1] firstObject];
            if (candidate.string) [lines addObject:@{ @"text": candidate.string, @"confidence": @(candidate.confidence) }];
        }
        NSString *text = [[lines valueForKey:@"text"] componentsJoinedByString:@"\n"];
        emitJSON(@{ @"ok": @YES, @"text": text, @"lines": lines });
        return 0;
    }
}
