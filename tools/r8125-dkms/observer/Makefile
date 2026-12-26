KDIR ?= /lib/modules/$(shell uname -r)/build
obj-m := rxtail_observer.o
ccflags-y := -Wall -Werror
all:
	$(MAKE) -C $(KDIR) M=$(CURDIR) modules
clean:
	$(MAKE) -C $(KDIR) M=$(CURDIR) clean
